# Paseo 对齐：手机文件浏览与预览

2026-10-21，D:/Agent，基线 `97f41d3059821c7626320ea9ac3cf70cb5966e7e` 上的未提交工作树。单 agent 实施和本地验证，保留既有变更。状态：已实现、本地集成与浏览器验证通过、真实 Electron Host 验证通过；生产验收未完成。

参考固定为 D:/paseo `6830c46e9a277af463515250db30f83edd9d16cd` 的 `packages/app/src/file-pane/`：目录/源码/预览分工，原生源码按行 FlatList，Markdown 相对链接。保留 NEXUS 样式和权限体系，未完整复制 Paseo 的编辑、监听和其他能力。契约见 [CONTRACT-FILES.md](./CONTRACT-FILES.md)。

## 实现

- 会话/文件标签保持聊天挂载，保留已选会话和草稿。文件夹优先、向上/面包屑、隐藏项、当前已加载名称筛选、200 项分页与刷新；扫描最多 10000 项，超出明确提示。
- UTF-8 文本/代码：行号、虚拟列表、横向滚动；长行最多展示 4096 字符并提示。Markdown 可切预览/源码、相对链接导航。PNG/JPEG/GIF/WebP 可适配/放大，解码失败有反馈；HTML/SVG 仅源码。外链不打开、嵌入图片不自动加载。
- `capabilities.get`、`file.list`、`file.read` 只读协议。Main 在读取前后检查已开放工作区，实际文件服务在 UtilityProcess。拒绝绝对目标路径、穿越、控制字符、Windows drive/UNC/ADS/设备名、symlink/junction；保留原有敏感路径策略，不继承全局文档或临时目录授权。
- 读取前后验证 fd、路径与版本；目录游标绑定目录版本/隐藏项。请求版本隔离迟到响应。活动文件页才读取，离线保留已加载内容、重连重读；旧 Host 提示升级，聊天仍可用。

源码：`src/shared/remoteFiles.ts`、`src/main/remote/WorkspaceFileService.ts`、`RemoteBridge.ts`、`src/main/host/entry.ts`、`apps/mobile/src/WorkspaceFiles.tsx`、`FilePreview.tsx`、`MessageContent.tsx`、`App.tsx`。新增依赖固定 `image-size@2.0.4`，仅使用四类图片头解析器；尺寸读取不等同于完整解码，UI 仍处理解码失败。[上游说明](https://github.com/image-size/image-size/blob/main/Readme.md)

## 验证

| 检查 | 结果与范围 |
| --- | --- |
| `npm run test:remote` | 43 pass / 9 文件 / 25.27 秒；含原有账号、本地真实加密 WebSocket、幂等和恢复。账号数据库为本地 PGlite |
| 文件专项 | 10 pass / 2 文件；全套后新增 512 KiB 图片精确边界并重跑。真实临时文件、Windows junction、路径、目录分页/旧游标、256 KiB 文本、图片尺寸、二进制/缺失、授权撤销、读取中换文件/换目录 |
| 实际 App 浏览器 | 24 项通过，无 pageerror。含目录/隐藏/筛选/空态/205 项分页、Markdown/源码/内链、实际图片解码、迟到响应、离线重连、旧 Host、聊天草稿保留与无任务重发 |
| 真实 Electron Host | Electron 34.5.8 UtilityProcess 实际执行能力查询/目录/文本/图片，拒绝未授权子工作区、穿越和写请求，原文保持；原 SQLite/jsdom/headless Word、崩溃恢复/进程清理通过 |
| 类型与构建 | 桌面 node/web、手机 typecheck；Electron build；Expo Web、iOS/Android JS/字节码导出均通过 |

浏览器使用实际 App/RemoteClient，账号 HTTP 被拦截、peer 为本地加密夹具；文件请求使用真实生产 WorkspaceFileService 和隔离临时目录。浏览器未连接 Electron Host；Host 由独立 smoke 验证，两层不能合称公网端到端。迟到场景先等待 slow.txt 实际读取进入阻塞点，再切文件并释放响应；没有向外部图片 URL 发出请求。

证据：[浏览器](./evidence-2026-10-21-files/browser.json)、[全套回归](./evidence-2026-10-21-files/remote-all.log)、[边界专项](./evidence-2026-10-21-files/file-boundaries.log)、[真实 Host](../agent-host/evidence/mobile-files-2026-10-21.json)、[构建](./evidence-2026-10-21-files/desktop-build.log)。截图：[目录](./evidence-2026-10-21-files/files-390.png)、[Markdown](./evidence-2026-10-21-files/file-markdown-390.png)、[源码](./evidence-2026-10-21-files/file-source-390.png)、[图片](./evidence-2026-10-21-files/file-image-390.png)。全部为隔离测试数据。

## 失败与修正

1. 首次浏览器按 link role 查找 Markdown 链接超时：默认库只输出可点击 Text。新增文件预览的 link/blocklink 可访问性规则，完整重跑通过。保留 `browser-first-failure.json/png`。
2. 首次 Host smoke 新增文件检查之后，旧脚本误把首条能力 response 当会话快照。改为选取包含 session 的 response，重新构建并完整重跑通过。保留 `host-first-failure.json`；未修改产品权限来放行。
3. 同时修复同路径重复打开取消在途读取、源码空行过多时展开参数超限、中文/制表符显示空间不足、目录自然排序同值时游标不稳定。加入确定性排序，不展示路径不匹配的旧正文。

## 限制与发布判断

文本限 256 KiB，图片限 512 KiB、边长 8192、像素预算 16M；目录页 200 项、扫描 10000 项。筛选针对已加载项，不是递归搜索。图片头校验不保证完整解码。路径检查是可信本机文件系统上的防护，不是对抗拥有本机文件系统控制权攻击者的原子沙箱。

没有文件编辑/上传/下载接口、语法高亮、PDF/DOCX 渲染、实时监听或 Git diff。返回文件页保留选择并重新读取；换工作区重置面板。未发布公网、未生成新的 Windows 安装包、APK/TestFlight；真机大字号/软键盘/锁屏/蜂窝切换与原生列表手势仍待验收。新版文件能力需要运行新版电脑 Host 和手机 Web 构建。
