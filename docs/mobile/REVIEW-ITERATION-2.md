# Paseo 对照迭代 2：交付与核验

2026-10-21，D:/Agent，单 agent 实现及本地核验。保留既有未提交变更；未发布公网、未生成 APK/TestFlight 或新的 Windows 安装包。状态：实现、类型检查、局部集成与本地浏览器通过；生产验收未完成。

完整特性清单和源码入口见 [PASEO-PARITY.md](./PASEO-PARITY.md)。参考固定为 D:/paseo `6830c46e9a277af463515250db30f83edd9d16cd`。

## 原先判断与实际修正

| 问题/差距 | 修复前 | 本轮结果 | 验证 |
| --- | --- | --- | --- |
| 长会话首次渲染 | ScrollView 全量挂载所有消息；未区分完整消息数据和需要同时呈现的 UI | 最近约 40 条，向前对齐完整用户回合；ID 边界保持正在阅读的历史；主动展开时按高度差恢复位置；回到最新收紧范围 | 本地实际 App：200 条初始 40，展开 80，追加后 82，回到最新 40；阅读位置偏移 0 像素 |
| 用户输入被当 Markdown | 用户消息也经过 Agent Markdown 渲染，星号/下划线和部分命令的可见文本可能改变 | 用户文本以 selectable Text 原样显示；Agent Markdown、思考与工具 blocks 不变 | 实际 App 验证 `**原样任务 160**` 等标点原样可见 |
| 会话难以找回 | 平铺卡片，只显示旧摘要，缺少日期分组和本地草稿提示 | 今天/昨天/最近七天/更早；搜索清除、计数与准确空态；显示当前会话未发送草稿或待确认原任务 | 日期/搜索/不可变性单测；实际 App 草稿指示与切换、搜索链路 |
| 模型目录变大后难定位 | 模型 sheet 只能滚动 | 按模型名、ID、供应商搜索，清除、无匹配反馈；保留默认模型入口、选中值和断线关闭 | 浏览器搜索/无结果/清除/选择；390×430 缩小视口里仍能完成选择 |
| 功能比较容易高估 | “审查”标签可能被误当作 Git/PR；桌面有功能不代表手机有 | 明确桌面 ReviewPane 为文件/会话概览、TerminalView 为行模式；给出文件、终端、Git、通知、语音、日程、记忆和文档的分端状态 | 只读核对实际源码，未添加无后端支撑的入口 |

主要源码：`apps/mobile/src/Conversation.tsx`、`historyWindow.ts`、`SessionList.tsx`、`sessionPresentation.ts`、`ModelSelector.tsx`、`App.tsx`、`Preview.tsx`。MessageRow memo 避免每次流式事件重复渲染未改变的消息；不以此宣称生产性能或功耗已达标。

没有发现 P0。高价值修正集中在历史挂载/阅读位置与用户输入呈现；没有修改服务端路径权限、工具权限、幂等、模型选择协议或长期记忆存储。本轮没有为通过测试而扩大 RPC 白名单。

## 证据

- `npm run test:remote`：**33 pass / 7 文件 / 24.23 秒**。上轮 28 项加本轮 5 项历史边界/分组逻辑用例；包括之前的真实本地加密 WebSocket、Better Auth/PGlite 边界。
- `npm run typecheck`、`npm run mobile:check`：桌面 node/web 与手机类型检查通过。
- Expo Web 导出通过；iOS/Android JS 导出通过。仅为 JS/字节码打包，不等于原生安装、软键盘或后台运行通过。
- `scripts/test-mobile-ui.mjs`：**19 项本地浏览器检查通过**，含新历史窗口、展开位置、增量保持、收紧、用户标点、日期/草稿、模型搜索和缩小视口；原审批/停止、跨会话草稿、断线恢复/无任务重放仍通过。无 pageerror。
- 浏览器使用实际 App 与 RemoteClient，但账号 HTTP 全部拦截、peer 为本地加密夹具；没有操作公网真实账号、真实模型供应商或真实任务。
- 本轮只改手机 UI/纯展示逻辑，未重复跑未改变的真实 Electron Host smoke；上轮结果只能作为其原有范围的历史证据，不能说成新功能的真机证据。

证据目录：[evidence-2026-10-21-iteration-2](./evidence-2026-10-21-iteration-2)。关键文件：[browser.json](./evidence-2026-10-21-iteration-2/browser.json)、[remote-all.log](./evidence-2026-10-21-iteration-2/remote-all.log)、[native-build.log](./evidence-2026-10-21-iteration-2/native-build.log)。截图：[日期与草稿](./evidence-2026-10-21-iteration-2/session-groups-and-drafts.png)、[历史展开](./evidence-2026-10-21-iteration-2/long-history-expanded.png)、[模型搜索](./evidence-2026-10-21-iteration-2/model-search-keyboard-viewport.png)。均为本地模拟数据。

## 失败、局限与学习

- 第一轮新浏览器场景未等初始历史滚动定位完成就滚到顶部并点击展开，预期 80 行超时；保留 `browser-first-failed.json`。脚本现在先验证初始底部定位，再等待“回到最新”确认上翻已进入脱离状态，仍严格断言 80 行和同一消息的坐标。随后完整链路通过，没有放宽挂载数量或位置阈值。
- 为失败路径补截图与 DOM/滚动度量，并在关闭本地浏览器后主动关闭测试 HTTP 连接；未修改产品连接逻辑。
- 学到的边界：初始定位、用户上翻、展开旧消息和最新流式事件是不同的操作；不能只凭消息总数或“没有抛错”证明位置正确，必须测同一消息的屏幕坐标。
- 当前仍保留全量会话快照在内存，网络没有分页；逐步展开会增加挂载数，不等于严格虚拟列表。若单回合本身非常大，为保留回合完整性会超过 40 条。200 条样本的 80% 初始 DOM 数量减少不能作为通用速度/内存收益承诺。
- 原生键盘、锁屏、Wi-Fi/蜂窝切换、低内存终止、大字号和后台功耗仍需真机验收；普通未发送草稿仍不承诺进程重启恢复。Web 保持原有内存身份策略。
- 本轮没有发布公网。下一项优先只读工作区文件树/文件预览及能力协商；移动 PTY、通知、语音和文档编辑分专项处理，详见功能对照。
