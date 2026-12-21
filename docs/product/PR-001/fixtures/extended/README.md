# PR-001 第二批版面回归样本

任务 task_eca4261deab7，2026-12-19，Windows 本机。对应 [PRD v1.1](../../PRD.md) T02、T03、T06、T11 与 [paper:v1](../../backend/CONTRACT.md)。首批 [SHA256SUMS](../SHA256SUMS) 八项复核一致。此目录的 [SHA256SUMS](SHA256SUMS) 单独封存。

## 输入和真值

|文件|独立目标|SHA-256|
|---|---|---|
|[mixed.pdf](mixed.pdf)|中文整行与包含宽窄字母、空格、中文逗号和分号的局部串|df0242bdbaac71036fa185b8defe7e56494fa6bfe0648e5eddae9a16a4c61eb3|
|[frame.pdf](frame.pdf)|偏移裁框、UserUnit 2、固有顺时针 90°、邻行排除|b66ca3655777659da4f1306e3004bada5f594ff3f9b1a26f2e937577ea27ea8d|
|[long-30.pdf](long-30.pdf)|每页 8 段正文、标题、唯一标记、末行、重复页眉及页码，共 630 行|ae3c67973caa7763468c5713202c2c21eee6951c83474f2b728ec8ec16e7040b|
|[extended.json](extended.json)|页框、逐行基线、原串、顺序、四角、字素范围、排除项、视图矩阵、阈值|7365e93502870db095fa1332f89b1d5880550e5921d440dde8e6ca78ec137bae|
|[extended-ink.json.gz](extended-ink.json.gz)|独立墨迹掩码，按文档、用例、页索引与视图区分|333ddc3a3c7a11633bbb619ff2954b2e864d6e2a569eaced7c615a63f988a9ee|
|[observed.json](observed.json)|测量版本、逐页原串哈希与差异、拖选点与方向、原始结果、几何、误差、漏盖及误盖|e4d0f54cbe1fdfba47ccd8938965880a612c74f3a5a08948d20a73a9899d50e4|

原创合成的河岸观察手册，数据为排版占位，非真实研究。source.cjs 定义字形、位置和阅读顺序。seal.cjs 先写文本与几何，再由 @napi-rs/canvas 按原始字体轮廓、字距和设计变换直接描出目标与其余文字的像素掩码。未加载 PDF 或调用被测提取器。掩码解压为 JSON，entries 中每个 target 和 other 均为 [设备 y, x 起, x 止) 行程，页内左上原点，像素中心判定，灰度 ≤128。目标暗像素覆盖 100%，其他文字误盖 0，抗锯齿边缘最多 1 设备像素。miss 统计全部未覆盖暗像素，beyond1 另列超出 1 px 的数量。build.cjs 校验真值后才合成 PDF，不写回真值。check.cjs 固定五个输入散列。

按 pages 和 lines 数组顺序阅读。页索引、字素起点均从 0 起，end 不包含。此批字符均为单个 BMP 码点的字素。交给 freeze 时根据页面实际 blockId 映射 key，跳过 role=margin，保留中文标点、大小写、空格及 LF 分隔。第 1、15、30 页分别选 SITE001、SITE015、SITE030 所在行。跨页选第 15 页末行至第 16 页标题，应为 `本节末行 END015，下一步核对测点。\n第 016 节 渡口的水位与风向`，排除第 15 页页码、第 16 页页眉及下一行。缺任一页时按契约拒绝提交，未在产品中验证。

## 字体与复跑条件

字体从本机 `%WINDIR%/Fonts/NotoSansSC-VF.ttf` 就地读取，Noto Sans SC 2.04，SHA-256 为 `763146584cf0710223441356b4395e279021b0806c196614377a7a0174ae074a`。字体内部版权、授权名和许可字段见 extended.json，fsType 为 0。依据 SIL Open Font License 1.1 生成改名的静态 BankWalk-Regular 子集，保留 Adobe 版权，随附 [OFL.txt](OFL.txt)，许可正文取自本地 pdfjs-dist 标准字体所附 OFL 1.1 正文。子集继续适用该许可。只嵌入文档所需字符，未复制整套系统字体。字重 400，1000 单位每 em，普通汉字全宽，W、i、l 的前进宽度为 878、275、284。PDF 使用 Type0、CIDFontType2、Identity-H、FontFile2 和 ToUnicode，未转成图片或用隐藏文本替代。

已生成的 PDF 与探针无需安装原字库。再生成依赖本机同散列字体，缺失或版本不同会停止。不要自行替换字体后复用字宽、墨迹和字节真值。子集生成只处理本批所需的 BMP 字形，未覆盖复杂塑形或组合字素。字体授权不扩展到其他系统字体。

项目依赖为 Electron 34.5.8 的 Node 20.19.1、pdf-lib 1.17.1、opentype.js 2.0.0、@napi-rs/canvas 0.1.100、pdfjs-dist legacy 4.10.38、Playwright 1.65.0，使用本机 Chrome 159.0.8154.108，无头 1200×1000、DPR 1。PowerShell 在项目根执行。

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
$d=New-Item -ItemType Directory -Force .tmp/pr001-fixtures
$env:TEMP=$env:TMP=$d.FullName
$n=(Resolve-Path node_modules/electron/dist/electron.exe).Path
$f='docs/product/PR-001/fixtures/extended'
& $n "$f/seal.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'source drift' }
& $n "$f/build.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'PDF drift' }
& $n "$f/check.cjs" 2>&1 | Out-String
if ($LASTEXITCODE) { throw 'probe drift' }
& $n "$f/check.cjs" --strict 2>&1 | Out-String
$LASTEXITCODE
```

seal 和 build 是再生成核验步骤，若只复跑现有样本，可从 check 开始。首次合成时在 seal 后给 build 加 `--create`。脚本保留已有文件，合成两遍并逐字节比较。浏览器只允许清单中的项目 PDF.js 文件、虚拟 HTML 和合成 PDF。主机解析、后台联网及 Service Worker 禁用，未测系统级网络。每次独立创建 `.tmp/pr001-fixtures/extended-*`，含 profile、cache、截图和 observed.json。

可选命令 `& $n "$f/build.cjs" --pages 300` 先保存独立真值，随后双生成至临时目录。用输出的目录末段替换 `& $n "$f/load-check.cjs" load-q8Obmv` 中的示例值。此次 `.tmp/pr001-fixtures/load-q8Obmv/long-300.pdf` 为 312354 字节，SHA-256 为 `2ab1a65e2c09dd9217b33109d5d2663ef664270e88ff143ab87efbff90e59d64`。PDF.js Node 独立核对 300 页 6300 行全等。只验证布局与解析负载，未填充到约 100 MiB，未运行产品性能门禁。

## 观测和缺口

最终默认复跑 `extended-blgWmM` 用时 11800 ms，退出 0，表示已复现诊断结果。严格复跑 `extended-F4VuBB` 用时 11552 ms，退出 1，原因为原生拖选不满足全量精确要求。两次 pages、frames、drags 数组逐项一致，无页面异常、告警或被拒请求。初轮 `extended-zG7BjG` 仅用源坐标拖选，漏标点和反向空选导致断言失败。保留原始记录和相同源坐标，再单列 DOM 端点实验。控制样本由源框直接计算，未替代鼠标结果。

PDF.js 关闭系统字体回退，getTextContent 关闭规范化，32 页 636 行全等，基线最大偏差 0，宽度最大偏差 5.69×10⁻¹⁴ 页单位以内。每条拖选路径都用 Playwright 实际按下、移动 25 步、释放并读取 Selection。source 取源矩形两边内缩 1 px，dom 用只读 Range 的字符边界内缩 1 px。未通过脚本直接设置选区。24 次拖选中 10 次原串完全准确，同时满足原串和参考墨迹的有 8 次。

|目标|源端点正反拖|DOM 端点正反拖|
|---|---|---|
|混排整行|均漏末尾句号，墨迹仍全覆盖|原串和参考墨迹准确|
|局部 `，Wiill WWW；`|均漏全角分号，墨迹仍全覆盖|原串准确，均误盖相邻 78 个暗像素|
|首中末标记|正拖均漏句号及 9 个暗像素，反拖均空|6 次原串与墨迹准确|
|第 15 至 16 页|均混入页码与重复页眉|同样混入，分别误盖 97、251 个暗像素|

裁框短件 MediaBox=[0,0,440,340]，CropBox 与有效 view=[20,30,420,310]。未旋转左下原点，u=(x−20)/400，v=(y−30)/280，四角依次为左下、右下、右上、左上。基线点 (120,240) 对应 (0.25,0.75)。实际旋转角为 (90°+额外角) mod 360°。k=倍率×2，以下变换按页面左上 CSS 坐标给出。DPR 已为 1，不再重复乘 UserUnit。

|额外角|实际角|源坐标投影，整体乘 k|100% 期望与实测点|125% 期望与实测点|
|---|---|---|---|---|
|0°|90°|(y−30,x−20)|(420,200)|(525,250)|
|90°|180°|(420−x,y−30)|(600,420)|(750,525)|
|180°|270°|(310−y,420−x)|(140,600)|(175,750)|
|270°|0°|(x−20,310−y)|(200,140)|(250,175)|

8 组矩阵和点偏差均为 0，理论四角最大偏差 1.14×10⁻¹³ CSS px 以内，逆投影归一化偏差 0，实际 DOM 覆盖框最大偏差 0.015625 CSS px，低于 1 CSS px 与 1e−7 阈值。独立掩码和画布均无漏盖、误盖。画布以两行基线中点 y=218 分离目标行和邻行。此处只测源四角经 PDF.js 视口回投和 CSS 落位，未测试产品生成的锚点或真实笔记回跳。

本批为独立离线诊断。尚未跑产品 Electron、IPC、冻结、长文全程滚动、DPR 和宽窄屏全矩阵、组合字素及性能放行。无 OCR 或模型参与。
