# PR-001 首批版面回归样本

2026-12-19 · task_eca4261deab7 · Windows 本机 · [PRD v1.1](../PRD.md) §3、4、6 · [接线 v1](../backend/CONTRACT.md) · [后端边界](../backend/HANDOFF.md)

**用途为联调与复现失败。** 入口 [layout.pdf](layout.pdf)，真值 [expected.json](expected.json) 与 [ink.json](ink.json)，实测 [actual.json](actual.json)。独立测试团队仍持有发布金标。仅在 Chrome 中对 PDF.js 的原生选择做实拖，未调用产品服务、IPC 或 Electron 阅读窗口。

## 项目根 PowerShell 复跑

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
$d=New-Item -ItemType Directory -Force .tmp/pr001-fixtures
$env:TEMP=$env:TMP=$d.FullName
$n=(Resolve-Path node_modules/electron/dist/electron.exe).Path
$f='docs/product/PR-001/fixtures'
& $n "$f/design.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'design drift' }
& $n "$f/generate.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'PDF drift' }
& $n "$f/probe.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'probe drift' }
```

已封存时可单跑最后的 probe 命令，它核对两个真值文件哈希，内存合成两次并逐字节对比现有 PDF。首次建样先运行 design 再运行 generate 加 `--create`，已有文件只比较。design 不导入任何 PDF 工具，先写源设计，再用独立画布按基线、字距、倍率和旋转逐行绘制参考掩码。封存顺序和哈希见 generate 与 SHA256SUMS。probe 只用本地依赖和固定输入，Playwright 拦截本地虚拟域下六项资源，其他请求拒绝，禁 Service Worker 和主机解析。临时数据、独立 Chrome 配置、缓存、截图和日志逐次分目录到 `.tmp/pr001-fixtures/run-*`。退出 0 表示已复现预定缺陷及几何对照，不能计作通过产品测试。

来源为本任务原创合成排版及项目内授权复用的首轮探针逻辑，原只读 `%TEMP%/PR001-36e48749/probe.cjs` SHA-256 为 `07e9103c2be77c58a46653a28ef65c827f636481d80746f1ca203ea19ce87a9f`，仅供项目本地回归。保留原目标位置并在第二页加右栏 GUARD，以便两页均具备左右栏，避免现有 layout.ts 将单行次页归为 column 0 与前页 column 1 冲突。未引入真实论文、第三方文稿或图像。PDF 使用标准 Courier 名称，不嵌入字体。仅 design 在本机就地使用 Windows 已装 Courier New 常规体生成整行像素掩码，字体散列在 ink.json，不分发字体。Chrome 使用系统字体回退。字体或平台变化可能改变像素及 DOM，须单列版本差异，保留原真值。

环境为 Electron 34.5.8 的 Node 20.19.1、pdf-lib 1.17.1 与 @napi-rs/canvas 0.1.100（MIT）、pdfjs-dist 4.10.38 legacy 与 Playwright 1.65.0（Apache-2.0）、本机 Chrome 159.0.8154.108 无头，1100×900，DPR 1。无安装、外部服务或模型。

## 判定与接线

- 页索引从 0 起，页标从 1 起。paintOrder 是绘制顺序，readingOrder 为版区顺序，逐例按 cases.order 锁定目标。每行以 id 对应 lines，range 为字素半开边界。框为未旋转 PDF 左下原点的 [左,下,右,上]，行设计高 16、基线下 4 上 12，字宽 9.6。表用 cell.rect 整格，表线不算文字。quad 依左下、右下、右上、左上对有效 view 归一化，u=(x−l)/(r−l)，v=(y−b)/(t−b)。逐角归一化误差 ≤1e−7，CSS 误差 ≤1 px。此样本 0° 映射 (x,350−y)，90° 映射 (y,x)，再乘倍率。实际产品用返回 transform 转设备坐标，再按 CSS/像素尺寸换算。
- 联调先 getPage 加载两个页面。从实际 blocks 绑定 blockId 和 tableId，样本键仅用于匹配。freeze 使用换行分隔，range 的 from/to 取首行 start 和末行 end，逆拖交换端点，首列单独传 table、page0=0、col=0。核对 raw、fragments、首列 tsv、resolve。缺页预期 NOT_READY。表头含义、单位和合并格未设定。
- ink 的 runs 按 [设备行号,起点,终点) 保存每个文字行的暗像素，页内左上原点。像素中心求交，灰度 ≤128，目标 100% 覆盖，非目标文字误盖 0，仅抗锯齿边缘允许 1 设备像素。independent 以预先生成的整行掩码计数。canvas 另数源设计 inkZone 中实际画布暗像素，仅诊断实墨，不反写期望。两种字体栅格不要求逐像素一致。sourceGeometry 用逐行或逐格源框并集，projections.control 用源行框回投。两者仅校验换算和测量工具。故意拓宽至右栏或邻格、移除第一页均触发相应误盖或漏盖。
- drags 是 100% / 0° 下 Playwright 鼠标按下、24 步移动、抬起，直接保留 Selection 原串及逐页 Range 矩形。projections.native 把正向跨页 Range 分页保存，再按 200% / 90° 回投，记录中心命中、与 DOM 差异、与源四角差异、漏墨和误盖。暗像素超过 1 px 的数量另计 beyond1。

## 两次复跑结果

`.tmp/pr001-fixtures/run-t6yDsw` 与 `run-KTRmLy` 分别耗时 1742、1746 ms，脚本均退出 0，真值与 PDF 散列一致，六次实拖和两个回跳结论一致。后者 actual.json 已复制至此，原目录含 before、正反拖选及 return PNG。路由均为六个本地资源，未见拦截外部请求或页面异常，未做系统级网络审计。

|用例|预期|Chrome 正反实拖或回跳实际|独立对照|
|---|---|---|---|
|双栏|LEFT1、LEFT2，无 RIGHT1/RIGHT2|均混入 RIGHT1，漏 2/67，误盖 29|源框漏 0，误盖 0|
|有线表首列|A11、C21，无 B12/D22|均混入 B12，漏 0/30，误盖 17|源格漏 0，误盖 0|
|跨页|ENDONE、STARTTWO 分两页|原串两向准确，参考掩码漏 8/90|源框漏 0，误盖 0|
|回跳 ENDONE|全覆盖|DOM 命中，源框偏差 10.45 px，画布漏 35/437，其中 32 超 1 px，掩码漏 31/375|源框两种计数均无漏盖、误盖|
|回跳 STARTTWO|全覆盖|DOM 命中，源框偏差 13.93 px，画布漏 42/535，其中 39 超 1 px，掩码漏 33/453|源框两种计数均无漏盖、误盖|

两个 DOM 边差均 ≤0.016 CSS px，最大实墨外溢分别为 7.75、11.828125 px。源框回投最大 CSS 边差 0.0125 px。完整产品拖选、结构识别、真机宽窄屏、其他旋转倍率与 DPR、跨页缺块阻断、表格 TSV 和笔记回跳尚未实测。后端使用禁用系统字体的渲染配置，本探针复现值不能移作其缺陷结论。
