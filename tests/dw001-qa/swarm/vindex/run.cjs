// Run in the isolated repository with its pinned GenOffice source mirror present.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
process.chdir(path.resolve(__dirname, '../../../..'))
const docs = 'docs/product/DW-001/'
const out = docs + 'qa/显示范围/'
const base = '.tmp/dw001-upstream-0688a850/'
const src = base + 'source/'
const renderer = 'apps/docs/src/renderer/'
const read = f => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
const tree = JSON.parse(read(base + 'tree.json'))
assert.equal(tree.sha, '0688a85052a5e9143e2f25c38c61b73fb4a9a026')
assert(!tree.truncated)
const blobs = new Map(tree.tree.filter(i => i.type === 'blob').map(i => [i.path, i.sha]))
const lengths = new Map()
function verify(f) {
  if (lengths.has(f)) return lengths.get(f)
  const data = fs.readFileSync(src + f)
  const sha = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex')
  assert.equal(sha, blobs.get(f), 'Git blob differs from pinned tree: ' + f)
  const lines = data.toString('utf8').split('\n').length
  lengths.set(f, lines)
  return lines
}

const rows = JSON.parse(read(docs + 'reference/review/review.json'))
const original = read(docs + 'DOCX功能清单-复核版.md')
const sections = [...original.matchAll(/^### ([A-Z0-9]+-\d+) · (.*)$/gm)]
const byId = new Map(rows.map(x => [x.id, x]))
assert.equal(rows.length, 1040)
assert.equal(byId.size, 1040)
assert.equal(sections.length, 1040)
assert.equal(new Set(sections.map(x => x[1])).size, 1040)
const [content, layout, ui, other] = ['文档内容渲染', '页面布局', '交互界面', '非显示']
const group = new Map()
// Assign the primary observable result of each entry, not its location in the ribbon.
// Ranges only address existing IDs (the command registry has intentional holes).
function assign(prefix, category, ranges = '*') {
  for (const range of ranges.split(' ')) {
    const [first, last = first] = range.split('-').map(Number)
    const ids = rows.filter(x => {
      const [p,n] = x.id.split('-')
      return p === prefix && (range === '*' || (+n >= first && +n <= last))
    })
    assert(ids.length, prefix + ' ' + range)
    for (const x of ids) {
      assert(!group.has(x.id), 'Duplicate mapping ' + x.id)
      group.set(x.id, category)
    }
  }
}
for (const p of ['ACC','CELL','EDGE','INS','LOOK','REJ','REV','RULE','ZOT']) assign(p,content)
for (const p of ['BAL','FRAME','OBJ','RUL','WRAP']) assign(p,layout)
for (const p of ['FIND','LOAD','MODE','NAV','RANGE']) assign(p,ui)
for (const p of ['PRO','SAVE']) assign(p,other)
assign('AI',ui,'1-21')
assign('AI',other,'22-26')
assign('BAR',ui,'1-3')
assign('BAR',layout,'4-12')
assign('CMD',other,'4-5 81 135 198-199 244 309 340-343')
assign('CMD',layout,'15-27 30-33 37-38 42-44 54-55 70-71 77-78 87 93-94 99 125 138 144-145 151-154 166 178-179 185-187 193-194 200-203 232 258 260-261 264-268 276-287 291 298 301-302 325 346 366-371 376')
assign('CMD',content,'12-13 29 39 52-53 56-69 73-76 79-80 82-86 88-92 95-98 100-108 111-118 123-124 127-130 143 147-150 155-164 167-177 180-184 188-190 195-197 204-205 208 211-219 224-226 229-231 233-243 245-246 248-249 252 259 269-272 288-290 292-297 300 310 312-314 323-324 326-327 330 336 350-358 363-365 372-375 377-381')
assign('CMD',ui,'1-3 6-11 14 28 34-36 40-41 45-51 72 109-110 119-122 126 131-134 136-137 139-142 146 165 191-192 206-207 209-210 220-223 227-228 247 250-251 253-257 262-263 273-275 299 303-308 311 315-322 328-329 331-335 337-338 344-345 347-349 359-362 382-384')
assign('CTX',layout,'3-4 9-10 12-13 42 46 53-54 60 67 76 92-93')
assign('CTX',content,'5-7 14 17-18 21 24 27-28 31-32 34-38 40-41 43 45 47 49-52 55-59 61-66 68-69 73 77-79 87-90 94-98')
assign('CTX',ui,'8 11 15-16 19-20 22-23 25-26 29-30 39 44 48 70 74-75 81-86 91')
assign('DOC',ui,'1-3 6-8')
assign('DOC',content,'4-5')
assign('DOC',other,'9-13')
assign('FID',layout,'1')
assign('FID',other,'2')
assign('KEY',other,'4-5 145 162-163')
assign('KEY',layout,'6 90-101 106 126-128 131-132 135 137 140 148-151 169-171 173-175')
assign('KEY',content,'14-16 26-27 70-89 102-105 107-113 124-125 129-130 133-134 136 138-139 141-144 146-147 159-161 164 172 183')
assign('KEY',ui,'1-3 7-13 17-25 28-69 114-123 152-158 165-168 176-182 184')
assign('MN',content,'66-75')
assign('MN',layout,'95-98')
assign('MN',ui,'5 17 61 64 192 197 199')
assign('QA',layout,'1')
assign('QA',ui,'2')
assign('QA',other,'3-5')
assign('R8',content,'3-6 8-9 11-14 19-20 24 27-30 33')
assign('R8',layout,'15-17 21-23 26')
assign('R8',other,'1-2 7 10 18 25 31-32')
assign('RB',layout,'4 8 49-75 110 113 141-151 156-159 268 287 384 469')
assign('RB',content,'14-21 78-84 89 119-121 197 221-225 236-237 247-250 289 308-309 330-358 397-400 405 415-456 475-480')
assign('RB',ui,'85 88 129 152 178-194 242 257 281-285 290-303 312-328 390-393 402')
assign('REC',other,'1 3-11')
assign('REC',content,'2')
assert.deepEqual(rows.filter(x => !group.has(x.id)).map(x => x.id), [])
const citedBy = new Map()
const formal = sections.map(([,id,title], index) => {
  const x = byId.get(id)
  assert.equal(x.title, title)
  const section = original.slice(sections[index].index, sections[index+1]?.index)
  for (const [k,value] of [['入口',x.entry],['复核',x.verdict],['验收',x.expected]]) {
    assert(section.includes('- **' + k + '**　' + value + '\n'), id + ' ' + k)
  }
  assert.equal(x.versions.upstream, tree.sha)
  assert(x.entry && x.expected && x.refs.upstream.length)
  const refs = x.refs.upstream.map(([file, start, end]) => {
    assert(file.startsWith(src))
    const f = file.slice(src.length)
    assert(start > 0 && start <= end && end <= verify(f), file)
    if (!citedBy.has(f)) citedBy.set(f, new Set())
    citedBy.get(f).add(id)
    return f + ':' + start + (end === start ? '' : '-' + end)
  })
  return [id,group.get(id),x.module,x.priority,title,x.entry,x.verdict,x.expected,refs.join(' · ')]
})
console.log(formal.length, citedBy.size)

const engine = 'packages/docx-engine/src/'
const dossiers = [...blobs.keys()].filter(f =>
  (f.startsWith(renderer) || f.startsWith(engine)) && /\.(?:tsx?|css)$/.test(f))
const files = dossiers.map(f => {
  verify(f)
  const ids = [...(citedBy.get(f) || [])]
  return [f,blobs.get(f),String(ids.length),ids.join(' ') || '无直接定位']
})
const originalCandidates = original.split('## 待补候选')[1].trim().split(/^### /gm).slice(1)
assert.equal(originalCandidates.length,12)
const candidates = originalCandidates.map((block,i) => {
  const [title,location,reason,expected] = block.trim().split('\n\n')
  assert(reason && expected)
  const refs = [...location.matchAll(/\.tmp\/dw001-upstream-0688a850\/source\/([^: ]+):([\d,]+)/g)]
  assert(refs.length)
  const paths = refs.map(([,f,lines]) => {
    for (const line of lines.split(',')) assert(+line && +line <= verify(f))
    return f + ':' + lines
  })
  return ['候选'+(i+1), [layout,layout,layout,layout,layout,layout,ui,ui,content,content,other,ui][i],
    '原清单候选','—',title,'原清单末尾','未独立编号',expected,paths.join(' · ')]
})
// These are test inputs and checks, not assertions that either program passed.
const probes = [
  [layout,'背景色与页眉占高','hf-phantom','hfPhantomSpec','同稿切换有无页面颜色，比较第一节、继承页眉和独立页眉的首行位置，重开检查没有保存多余段落。'],
  [layout,'段跨页后的段前距','pagination-cuts','leadDropsSpaceBefore','同一段分别自然分页和手动换页，测量页首段前距及下段位置。'],
  [layout,'孤行与长段续排','pagination-lines','sliceWithLineSplit','逐行编号，开启和关闭孤行控制，比较分行、跨页文字连续性和每一页的纸张实际高度。'],
  [layout,'每页脚注重新编号','note-page-settle','NotePageSettle','增加页首长段迫使脚注跨页，复查页内先后顺序、重编号是否稳定和注体是否盖住正文。'],
  [layout,'尾注落在节末','editor/section-endnotes','endnoteHomesOf','两节均放尾注，比较节末、文末两种位置和跨节修改后的归属。'],
  [layout,'文档字符网格','char-grid','charPitchPt','同一行中英文和数字，切换字符网格与仅行网格，逐字测横坐标和分行点。'],
  [layout,'段落框与竖排文字','editor/para-frame','paraFrameCss','设置带文字的浮动段落框，检查框与正文的避让、文字方向及跨页位置。'],
  [layout,'浮动表格后的段距','editor/float-table-spacing','floatTableSpacingDecorations','相同内容分别设浮动表和嵌入表，核对前后段间距及表后首行。'],
  [layout,'避头尾与标点压缩','editor/cjk-punct-shrink','forbidsLineStart','窄列中安排引号、括号、顿号和连续标点，检查各行首尾字符和字距。'],
  [layout,'超宽独立公式换行','editor/math-wrap','planWrapLines','窄栏中放带括号和多级运算的长公式，检查分行运算符、续行缩进和页边越界，保存后核原 OMML。'],
  [layout,'近邻悬浮对象绕排','editor/wrap-obstacles','placeLine','左右两张浮图间只留窄缝，核文字避让、恢复整行的起点及换页行为。'],
  [layout,'同段多图环绕','editor/wrap-group','wrapGroupCss','同一段落锚定两张图片，设置同侧与异侧绕排，核图间遮挡和正文起点。'],
  [layout,'相邻段落边框合并','editor/para-border-merge','borderMergeFlags','连续三段使用相同边框，再只改中段底纹，比较段间横线、段前后间距和边框分组。'],
  [layout,'连续软换行空行','text-layout/blank-row-breaks','blankRowBreaks','给首部和连续软换行单独设字号，比较空行高度与下段位置。'],
  [layout,'锚点段落制表位','text-layout/stray-tab-stop','planStrayTab','保留锚点旁的制表符和短文字，比较引导线、对齐及图文间距。'],
  [layout,'不同字体的段落行框','text-layout/para-line-box','textParaLineBox','同段中英混排并夹入大字号上标，比较首行基线、行框及下段位置。'],
  [layout,'分节与表格可用宽度','table-layout/section-budget','sectionWidthBudget','纵向和横向两节各放一份相同宽度表格，核外缘、列宽总和和换行点。'],
  [layout,'竖排单元格旋转边距','editor/vertical-cell-boxes','turnedBoxVars','四边边距不同的单元格设置两种竖排方向，比较文字边界、行高、格线。'],
  [layout,'单元格适应文字','editor/cell-fit-text','fitTextScale','给窄格设置 tcFitText，比较一行长文字的压缩程度、断行和相邻单元格。'],
  [layout,'节间相对图片尺寸','+relative-size','drawingRelSizeOf','同图按纸张或页边距的比例设宽度，切换纸张方向，比较尺寸与锚点。'],
  [content,'纹理底纹','editor/shading-hatch','shadingHatchCss','以相同前景和背景色分别画斜线和交叉纹理，检查角度、密度和主题色。'],
  [content,'嵌入字体加载','embedded-fonts','adoptEmbeddedFonts','使用许可允许嵌入的字体样本，等待字体就绪后比较字宽和行数，重开确认无跳行。'],
  [content,'双向数字分隔符','text-layout/inline-segments','rtlNumberSeparators','在希伯来语和阿拉伯语段落中嵌入时间、百分比和英文，核标点与数字顺序。'],
  [content,'多级列表交叉引用','editor/number-refs','refreshNumberRefs','同一段分别引用短编号、完整上下文编号，增删前一项并更新域，比较显示值。'],
  [content,'自定义几何图形','editor/shape-svg','custGeomBackgroundCss','比较自定义路径的填充、轮廓、旋转和图形内部文字方向。'],
  [content,'符号字体编码','+symbol-fonts','decodeSymbolChar','同段包含 Symbol 和 Wingdings 字符，比较实际字形，重开核原字体和编码。'],
  [content,'旧版 EQ 域','+eq-field','eqFieldToOmml','分式、数组和加圈域切换结果与代码，检查括号、上下标及文字基线。'],
  [content,'旧版 MathType 公式','+mtef','oleBytesToOmml','用离线合成的旧式公式对象核对根号、分式和字体，不执行嵌入对象。'],
  [content,'MathType 公式编号','+equation-number-fields','readEquationNumberField','混合带章编号和序列编号的公式，核对编号位置及引用值。'],
  [content,'表格样式与直接底色','+table-style-cells','effectiveCellFill','首行带状表与直接设置背景色叠加，核对例外单元格和相邻格实际颜色。'],
  [content,'复选框自定义符号','+checkbox-control','sdtCheckboxGlyphs','分别打开选中、未选中的内容控件，比较字体和字形，切换后重开。'],
  [content,'整块内容控件','+parse-sdt','parseSdtBlock','混合控件段落、表格和普通段落，核占位提示、边界以及保存后的可见内容顺序。'],
  [content,'传统 VML 图形','+parse-vml','vmlRotationDeg','旋转文本框和组合图形使用 VML 兼容分支，检查翻转、角度和大小。'],
  [content,'TIFF 内嵌图片','+tiff','tiffToDataUrl','使用已知颜色和像素尺寸的 TIFF，核首开和重开解码、宽高比与颜色。'],
  [content,'矢量元文件','+metafile','metafileToDataUrl','分别嵌入简单 WMF 与 EMF，比较矢量线条、文本和缩放后的可见内容。'],
  [content,'外部格式片段','+alt-chunk','altChunkKind','只用包内 HTML 片段，比较段落和表格的显示次序，重开核包内源部件保留。'],
  [ui,'混排选区底色连续性','editor/selection-highlight','collectSeamRects','正反选择中英文交界，观察字符间隙、跨行和表格选区是否漏涂或外溢。'],
  [ui,'直接拖动表格行高','editor/table-row-drag','draggedRowHeightTwips','拖动合并单元格附近的行边线，检查预览、取消、松手、撤销和重开。'],
  [ui,'草稿视图自动分页线','editor/draft-view','syncDraftBreaks','同一份长文包含自然与强制分页，切换草稿视图，检查分隔线数量、标签和编辑后刷新。'],
  [ui,'深色纸面与文档颜色','editor/dark-page','darkPageColor','以深浅字体、底纹和边框组合测试深色纸面，核可读性及恢复浅色后的文档值。'],
  [ui,'多页视图自适应','multipage','multipageColumns','逐渐缩窄窗口直至列数变化，核纸面重叠、页序、缩放及滚动位置。'],
]
const extra = probes.map(([category,title,module,fn,expected],i) => {
  const f = (module.startsWith('+') ? engine + module.slice(1) : renderer + module) + '.ts'
  verify(f)
  assert(!citedBy.has(f), 'already referenced ' + f)
  const line = read(src + f).split('\n').findIndex(l =>
    new RegExp('^export (?:async )?(?:function|const|class) ' + fn + '\\b').test(l)) + 1
  assert(line > 0, f + ' ' + fn)
  return ['补测'+(i+1),category,'源码反查','—',title,fn,'未单列验证',expected,f + ':' + line]
})
console.log(candidates.length,extra.length,files.length)
const names = ['编号','主分类','模块','优先级','检查项','入口或函数','原静态记录','预期检查','上游定位']
const counts = [content,layout,ui,other].map(k=>[k,formal.filter(v=>v[1]===k).length])
const all = [...formal,...candidates,...extra]
const citations = rows.reduce((n,x) => n + x.refs.upstream.length,0)
const rendererCount = files.filter(x=>x[0].startsWith(renderer)).length
const referenced = files.filter(x=>+x[2]>0).length
const ts = values => '\uFEFF' + values.map(row=>row.map(value=>{
  assert(!/[\n\r\t]/.test(value))
  return /^[=+@-]/.test(value) ? "'" + value : value
}).join('\t')).join('\n') + '\n'
const summary = `# DW-001 显示范围核对

[在浏览器中按编号、入口和源码搜索](./index.html) · [逐项清单](./检查项.tsv) · [上游源码反查](./上游文件.tsv)

## 数量与判定

复核版的 ${formal.length} 个正式编号逐一对照了标题、原始入口、静态记录、预期检查和上游位置。原始复核依据保存在 [review.json](../../reference/review/review.json) 和 [复核版清单](../../DOCX功能清单-复核版.md)。${citations} 处上游定位分布在 ${citedBy.size} 个文件中，含渲染器以外的主进程、共享包等。

| 主要观察对象 | 正式编号 | 划分依据 |
|---|---:|---|
${counts.map(([k,n],i)=>'| '+k+' | '+n+' | '+['字形、格式、图表、表格、对象、审阅内容和动态域的视觉结果','纸张、分节、页眉页脚、列、段距、绕排、定位和分页','命令入口、应用面板、焦点、视图操作、选择和导航行为','主要验证存储、数据读取、权限、恢复和完整性，仍保留其入口'][i]+' |').join('\n')}

每个正式编号只归一个主类。相同动作从右键、键盘或菜单触发时各自保留。个别任务同时涉及其他类别，例如页眉距离输入既需验控件，又需比较纸面位置。原静态记录保留历史口径，不能证明当前分支通过或失败。此索引不执行应用或更新测试结论。

## 补测边界

原清单还列有 ${candidates.length} 条待补候选。另按上游源码补列 ${extra.length} 个具体场景，包括超宽公式换行、旧式公式、页眉占高、浮动表格和分节尾注。补测与候选的编号仅用于本索引，不计入正式编号。**没有独立引用只说明原始定位未直接指向该源码文件**，已有综合用例可能覆盖部分行为，不能由此判断本地缺少功能。

[文件表](./上游文件.tsv) 枚举固定上游 apps/docs/src/renderer 下的 ${rendererCount} 个 TS、TSX 或 CSS 文件，以及 packages/docx-engine/src 下的 ${files.length-rendererCount} 个同类文件。共 ${files.length} 个文件，其中 ${referenced} 个有正式编号的直接定位，${files.length-referenced} 个没有。文件数不能折算成功能数。上游模板、字体二进制、截图、系统对话框和外部服务不在此文件统计内。

## 复现

在含固定上游镜像的独立工作树根目录运行 \`node tests/dw001-qa/swarm/vindex/run.cjs\`。脚本核对本地上游树清单 \`${tree.sha}\`、源码 Git 对象摘要、行号范围、正式编号唯一性和补测函数定位。路径从 \`${src}\` 开始。脚本不访问网络。执行完成后用 \`git diff --exit-code -- docs/product/DW-001/qa/显示范围\` 检查已跟踪结果是否变化。

动态验证应使用相同输入、视口、字体和缩放，记录构建、步骤、首开与保存重开截图、实际测量、计时和偏差。无测量的项目保持待验。界面路径验证和写盘后文档内容验证分别记录。
`
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>DW-001 · DOCX 显示范围</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f5f7;color:#202e39;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:1380px;margin:auto;padding:22px}h1{font-size:26px;margin:8px 0}p{margin:6px 0 14px}a{color:#005b67}header{background:#eff5f7;position:sticky;top:0;padding:10px 0;box-shadow:0 5px 5px #002a3a0a;z-index:1}
nav,section{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
input,select,button{border-radius:5px;padding:9px;font:inherit;background:#fff;border:1px solid #afc1ca;color:inherit}input{flex:1;min-width:160px}
button{cursor:pointer}button:disabled{opacity:.45;cursor:default}section{margin-top:10px;justify-content:flex-end}output{margin-right:auto}
article{background:white;border:1px solid #dbe4e9;border-radius:6px;padding:14px 18px;margin:12px 0;overflow-wrap:anywhere}strong{font-size:17px}small{color:#4a6070;display:block;font-size:14px}code{color:#075967;white-space:pre-wrap}
summary{cursor:pointer;color:#005b67}details{margin-top:6px}
</style></head>
<body><main><small>Native Science　/　DW-001　/　GenOffice 0688a850</small>
<h1>DOCX 显示范围</h1><p>${counts.map(([k,n])=>k+' '+n).join('　')}。共 1,040 个正式编号，另列 ${candidates.length} 个候选和 ${extra.length} 个源码补测场景。<br>这里显示的是原清单静态记录。当前版本运行结果需另查实测报告。 <a href="检查项.tsv">逐项表</a> · <a href="上游文件.tsv">源码表</a> · <a href="README.md">统计说明</a></p>
<header><nav><input type="search" id="q" aria-label="关键词" placeholder="搜索编号、标题、入口、验收内容或上游文件">
<select id="type" aria-label="编号来源"><option value="">全部来源</option><option>正式编号</option><option>候选</option><option>补测</option></select>
<select id="category" aria-label="主分类"><option value="">全部分类</option>${counts.map(([k])=>'<option>'+k+'</option>').join('')}</select>
<select id="verdict" aria-label="原静态记录"><option value="">全部静态记录</option>${[...new Set(all.map(x=>x[6]))].map(k=>'<option>'+k+'</option>').join('')}</select>
<button id="clear">重置</button></nav><section><output id="status" aria-live="polite"></output><button id="back">上一页</button><button id="next">下一页</button></section></header>
<div id="results"></div></main>
<script>
const rows=${JSON.stringify(all).replaceAll('<','\\u003c')}
const el=id=>document.getElementById(id)
const input=['q','type','category','verdict'].map(el)
let page=0
function show(){
  const [q,type,category,verdict]=input.map(e=>e.value.trim())
  const words=q.toLowerCase().split(/\\s+/)
  const subset=rows.filter(row=>{
    const source=row[0].match(/^(候选|补测)/)?.[0] || '正式编号'
    if(type && source!==type || category && row[1]!==category || verdict && row[6]!==verdict)return false
    const text=row.join(' ').toLowerCase()
    return words.every(w=>text.includes(w))
  })
  const start=page*25
  el('status').textContent=subset.length ? '第 '+(start+1)+'–'+Math.min(start+25,subset.length)+' 项，共 '+subset.length+' 项' : '没有匹配项'
  el('back').disabled=!page
  el('next').disabled=start+25>=subset.length
  el('results').replaceChildren(...subset.slice(start,start+25).map(([id,cat,mod,p,title,entry,status,test,refs])=>{
    const item=document.createElement('article')
    function add(tag,text,parent=item){const e=document.createElement(tag);e.textContent=text;parent.append(e);return e}
    add('strong',id+'　'+title)
    add('small',[cat,mod,p,'原记录　'+status].join('　·　'))
    add('div','入口　'+entry)
    add('div','检查　'+test)
    const details=add('details','')
    add('summary','上游定位',details)
    add('code',refs.split(' · ').join('\\n'),details)
    return item
  }))
}
for(const e of input)e.oninput=()=>{page=0;show()}
el('clear').onclick=()=>{for(const e of input)e.value='';page=0;show()}
el('back').onclick=()=>{page--;show();window.scrollTo(0,0)}
el('next').onclick=()=>{page++;show();window.scrollTo(0,0)}
show()
</script></body></html>
`
const artifacts = {
  'README.md': summary,
  '检查项.tsv': ts([names,...all]),
  '上游文件.tsv': ts([['上游相对路径','Git 对象','直接引用编号数','原始编号'],...files]),
  'index.html': html,
}
fs.mkdirSync(out, {recursive:true})
for (const [name,data] of Object.entries(artifacts)) fs.writeFileSync(out+name,data)
console.log({counts,citations,referenced,rendererCount})
