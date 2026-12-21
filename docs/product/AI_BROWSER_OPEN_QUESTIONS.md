# AI Browser 困难与待决问题

- 更新时间：2026-11-12
- 用途：无人值守开发时，遇到无法自行拍板或需要实测的问题登记在此，不猜、不绕过。
- 规则：每条包含“现象/证据 → 影响 → 当前处理 → 待办”。解决后移入进度文档并保留历史。

---

## Q-01 CDP Fetch 与 browser-use daemon 并发

- **现象**：Phase A 用独立 CDP 客户端验证 `Fetch.enable` 可拦 HTTPS POST；browser-use 自己也有一个 browser-harness daemon 连接同一 target。两者同时存在时，Fetch 事件是否会重复投递、`continueRequest` 是否会被另一个会话干扰，未验证。
- **影响**：如果策略层与执行层抢同一个请求，可能出现重复放行/误拦，读模式安全边界失效。
- **当前处理**：设计上让 Nexus 的 `CdpPolicy` 单独持有一条 CDP 连接，browser-use 不启用 Fetch；先按此实现，Phase B 加并发测试。
- **待办**：写一个 spike：同时跑 Agent + Fetch 策略 5 分钟，统计 `requestPaused` 次数、重复 requestId、误拦；确认是否需要把策略放进 sidecar 的同一连接。

## Q-02 HTTPS 升级与 CONNECT 隧道的策略边界

- **现象**：Chrome 把 `http://example.com` 自动升级到 HTTPS，走 CONNECT；HTTP 代理看不到隧道内方法。CDP Fetch 能看到并拦截。
- **影响**：代理层的方法白名单不可靠；如果只靠代理，读模式可被 HTTPS POST 绕过。
- **当前处理**：CDP Fetch 为主策略；代理只做 CONNECT 主机/SSRF；不关闭 HttpsUpgrades（关闭会降低安全性且不解决其他 HTTPS 站点）。
- **待办**：确认 `Fetch.failRequest` 的错误对 agent 的可读性；是否需要把 `BlockedByClient` 映射成明确错误（而不是让模型反复重试）。

## Q-03 fake-IP / DNS 解析策略

- **现象**：Clash/TUN 把 `example.com` 解析为 `198.18.0.73`，`ipaddress.is_private=True`，代理误拒。
- **影响**：大量使用 Clash/TUN 的用户会被误杀；如果简单放行 198.18/15，又可能放过真实内网。
- **当前处理**：spike 放行 198.18.0.0/15，仍受域名白名单约束；生产策略未定。
- **待办**：决定生产解析策略（DoH / 系统解析器 / 显式 fake-IP 排除 / 只信域名白名单）；补 IPv6、字面 IP、重定向到私网的测试。

## Q-04 screencast 尺寸与帧率

- **现象**：`--window-size=1280,800` 下 screencast 帧为 1264×705；动画页 97.5fps（未限流）。
- **影响**：坐标映射需要按实际 viewport 计算；高帧率会浪费 CPU/带宽。
- **当前处理**：Phase C 用 `Emulation.setDeviceMetricsOverride` 固定 1280×800；渲染端按 10-15fps 消费，落后丢帧。
- **待办**：验证 override 后帧尺寸、HiDPI、面板缩放、隐藏面板时是否停流。

## Q-05 模型兼容性与成本

- **现象**：V4 Pro 多数任务通过，但会间歇性返回 `ModelRequestRejectedError: Thinking mode does not support this tool_choice`（400）；Flash 同样问题更频繁。
- **影响**：同一 fixture 曾 2/3、1/3；直接导致任务失败。
- **当前处理**：默认 `deepseek-v4-pro`；主进程对 `deepseek*` 默认传 `reasoning_effort=none`（`NEXUS_BROWSER_REASONING_EFFORT` 可覆盖）。设置后 NL fixture 3/3，耗时 8.6/16.8/12.2s。
- **待办**：建 provider×model 兼容矩阵（DeepSeek/OpenAI/Anthropic/Ollama）；记录每任务 token/成本；确认 `reasoning_effort=none` 对其他 provider 的影响（当前仅 deepseek* 默认）。

## Q-06 PyInstaller 打包

- **现象**：缺 `genai_prices`/`pydantic_ai_slim` 元数据会启动即崩；补 `--copy-metadata` 后 77MB、0.36s。
- **影响**：发布包必须在干净机验证；元数据列表可能随依赖升级变化；签名/杀软误报未测。
- **当前处理**：Phase A 用命令行 `--copy-metadata`；Phase F 固化 `scripts/package-sidecar`。
- **待办**：写可复现构建脚本；锁定元数据列表；代码签名；干净 Windows VM 安装/运行/卸载。

## Q-07 sidecar 协议细节

- **现象**：Phase A 只有 CLI，没有 JSON-RPC；事件粒度受 1.0.2 日志限制。
- **影响**：Nexus 无法流式展示步骤；取消/partial/错误码需要契约。
- **当前处理**：W1-01..07 已实现 NDJSON JSON-RPC：initialize/task.start/task.cancel/task.status/health/shutdown；错误码 1001-1008；事件 phase/log/error + task.result；heartbeat 默认 5s；shutdown 取消 active run；ProcessGuard 拒绝双实例；31 个 pytest。
- **待办**：`task.status.steps` 仍固定 0；未做背压；未加 `task.result` 方法（结果在 `task.status` 与 `task.result` 事件中）；stdio 长连接并发未测。

## Q-08 Chrome 生命周期与 profile

- **现象**：Phase A 每次 spike 用独立 profile；未验证复用 profile、登录态保留、孤儿清理、多实例。
- **影响**：影响“接管/继续”和磁盘占用；孤儿进程会污染用户机器。
- **当前处理**：每 run 一个 profile；应用退出杀进程树；启动前扫描孤儿。
- **W1 进展**：`task.cancel` 0.03s，Chrome 存活、CDP 仍应答；`ProcessGuard` 拒绝同机双 sidecar。
- **待办**：验证同 profile 二次启动、headful 弹出/收回、崩溃恢复、端口冲突、下载目录清理；外部 Chrome/daemon 孤儿由 Nexus main 进程树管理。

## Q-09 写模式 ActionPlan

- **现象**：写模式设计为“browser-use 出计划，Nexus 执行”，但 `backendNodeId` 会过期，计划里的目标如何在执行时重新定位未定。
- **影响**：写模式可能点错元素或提交失败；这是高风险路径。
- **当前处理**：已实现 `ActionPlan` 契约、`browser_plan`/`browser_execute_plan` 工具、`planExecutor`（仅 selector 目标；submit 必须是显式 `plan.submit`；无 approval 拒绝）。
- **待办**：真实模型 write-plan smoke；React 受控输入的 `Input.insertText` 兼容；upload；role/name 目标重定位；幂等账本与失败回退。

## Q-10 真实站点与合规

- **现象**：GitHub/B站/携程的真实页面存在反爬、登录墙、地域限制、改版；测试方案只用 fixture 进 CI。
- **影响**：fixture 通过不等于真实站点可用；自动化可能违反站点条款。
- **当前处理**：真实站点只做人工探索；不加 stealth/反检测；遇到验证码暂停。
- **待办**：列出允许探索的站点与频次；记录 ToS 风险；真实站点结果只作参考，不作门禁。

## Q-11 登录/验证码/MFA 的 UI 状态

- **现象**：设计有 `LOGIN_REQUIRED`/`CAPTCHA`/`MFA`/`PAYMENT`/`CONSENT`/`AMBIGUITY`。
- **影响**：用户接管体验与恢复语义不明确；凭证可能误入聊天/日志。
- **当前处理**：`BrowserHost` 每 2s 探测 password input / login URL / captcha 文本，命中后取消 sidecar 任务、状态切 `waiting_user`、面板显示提示与“继续”；等待者收到 `blocked`；`resume` 以原目标+“用户已完成登录”重开。用户在面板内直接输入，聊天不收密码/验证码；输入转发只记录键码。
- **待办**：真实登录/CAPTCHA/MFA 站点验证；MFA/PAYMENT/CONSENT 的专门探测与文案；恢复后的草稿保留；超时与重试策略。

## Q-12 1.0.2 日志粒度与 UI 步骤

- **现象**：1.0.2 移除了 step callbacks，只有 INFO 日志。
- **影响**：UI 不能承诺“每步一条”，步骤时间线只能尽力解析。
- **当前处理**：事件分 phase/log/result/error；文案不承诺逐步审批。
- **W1 进展**：日志桥已工作（smoke 收到 8 条 phase/log 事件，密钥未泄漏）。
- **待办**：定义日志解析规则与降级显示；当日志缺失时显示“执行中”，不伪造步骤。

## Q-13 “goal 模式”工具缺失

- **现象**：当前会话没有独立的 goal 开关/工具；用户要求“设置 goal 模式继续开发”。
- **影响**：无法真正设置一个持久 goal；只能用进度文档 + 无人值守任务近似。
- **当前处理**：写 `AI_BROWSER_PROGRESS.md` 作为恢复入口；用闲时任务继续 Phase B。
- **待办**：如果产品后续提供 goal 原语，把进度文档接入；当前不阻塞开发。

## Q-14 browser-use 日志/遥测的脱敏覆盖

- **现象**：1.0.2 默认有 telemetry；任务文本/页面文本可能进入日志。
- **影响**：可能把用户数据写入日志或外发。
- **当前处理**：`ANONYMIZED_TELEMETRY=false`；日志桥做密钥/敏感字段脱敏。
- **待办**：实测 telemetry 关闭后是否还有网络请求；对日志做敏感词/密钥扫描；确认 transcript 的保留策略。

## Q-15 性能与资源

- **现象**：97.5fps 未限流；Chrome+sidecar 内存未测。
- **影响**：长时间任务可能占满 CPU/内存；面板卡顿。
- **当前处理**：渲染端限 10-15fps、丢帧、隐藏暂停；sidecar 心跳。
- **待办**：30 分钟任务的内存/CPU 采样；确定空闲/运行预算（开发方案 AB-40）。

---

## Q-16 `task.status.steps` 是占位值

- **现象**：W1 的 `task.status` 返回 `steps: 0`；1.0.2 没有逐步回调，只有日志。
- **影响**：Nexus 若把 steps 当真实进度，会显示假进度。
- **当前处理**：契约保留字段，UI 必须显示“执行中/未知”，不显示 0/30 这种假精确值。
- **待办**：Phase C 改为从日志解析“phase”，或移除 steps 字段；在 UI 设计里落实。

## Q-17 模型配置缺失是异步失败

- **现象**：`task.start` 只校验 goal/cdpUrl/mode；模型配置缺失时，失败发生在 `BrowserUseRunner.run`，以 `status=failed` 的结果返回，而不是同步 JSON-RPC 错误。
- **影响**：Nexus 需要从 `task.result`/`task.status` 里读错误，不能在 start 时立即提示。
- **当前处理**：失败结果带 `unverified=["run failed"]` 和脱敏后的 message。
- **待办**：决定是否在 `task.start` 前做 config preflight；若要同步错误，补 `MODEL_CONFIG_MISSING` 的同步校验。

## Q-18 结构化 BrowserResult 的样本量

- **现象**：W1 smoke 用 V4 Pro 得到 1 个 `completed` + 1 条 evidence（商品名/价格/quote），但只有 1 个样本。
- **影响**：不能据此断定所有任务都能稳定产出 evidence；模型可能返回 `partial` 或空证据。
- **当前处理**：`to_result` 不会把纯文本提升为 completed；空证据被契约拒绝。
- **待办**：跑 20 条 L1 样本统计 evidence 产出率；对其他 provider 做同样验证。

---

## Q-19 supervisor 重启与孤儿清理的归属

- **现象**：W1-06 只做 sidecar 侧心跳、优雅关闭、单实例锁、run 清理；真正的崩溃重启循环在 Nexus main（W3-02）。
- **影响**：如果 main 不重启 sidecar，用户会看到任务卡在 running；如果 main 不清理进程树，Chrome/daemon 可能残留。
- **当前处理**：sidecar 暴露 `health` 与 `heartbeat`（默认 5s）；`ProcessGuard` 防止双 sidecar。
- **待办**：W3-02 实现 5s 心跳超时 → 重启一次 → 失败上报；Chrome/daemon/sidecar 进程树清理；启动前孤儿扫描。

---

## Q-20 Phase F 打包网络与剩余项

- **现象**：在线 `npm run package` 在 `@electron/rebuild`（www.electronjs.org:443）和后续 Electron/winCodeSign 下载处超时；`npmRebuild:false` 只绕过第一段。
- **影响**：不能直接产出 portable/NSIS 安装器与干净机验收。
- **当前处理**：用本地 Electron dist 离线打包 `--win dir` 成功；`--win portable` 产出 `release/NEXUS-AGENT 0.1.0.exe`（175MB）；`release/win-unpacked/resources/sidecar` 含 sidecar；packaged app E2E 启动 bundled sidecar 通过（state idle）。另修复 packaged exe 漏 `serve` 参数导致 code 2 退出的缺陷。
- **待办**：代码签名、干净 VM 安装/运行/卸载；在线下载源恢复或提供离线缓存后重跑 `npm run package`。

## Q-21 全量基线测试非全绿

- **现象**：`bun test tests/` 15 fail/1 error（Skill、真实 docx 附件 20、Word 页眉页脚 TDD、WS E2E 超时）。
- **影响**：全量 bun 门禁不能宣称 100% 绿；但这些不是 AI Browser 模块引入。
- **当前处理**：浏览器定向测试全绿；vitest 已补齐 6 种语言的 `taskAwaitingBadge` 并更新 ApprovalCard 过期文案断言，**257 pass / 0 fail**；未改 docx/skill/server 相关文件。
- **待办**：由对应模块 owner 修复 bun 基线；AI Browser 门禁以浏览器定向套件 + E2E 为准，并在报告中如实标注基线红色。

## Q-25 浏览器任务强制切到 code 多 pane 模式

- **现象**：应用默认 `workMode='cowork'` 只渲染聚焦 pane；split 布局不显示。为满足“聊天旁边浏览器”，任务启动时会 `setWorkMode('code')`，再右侧 split。
- **影响**：用户从 cowork 单 pane 视图被切到 code 多 pane 视图；这是可见的模式变化。
- **当前处理**：E2E 验证 chat 与 browser 各约 509.5px 并排。
- **待办**：产品确认是否接受自动切换；若不接受，改为在 cowork 视图内提供右侧辅助栏或显式“并排查看”按钮。

## Q-22 聊天流暂无独立浏览器结果卡

- **现象**：结果 summary/evidence/未验证项目前显示在浏览器面板底部；聊天流只显示工具调用/结果文本。
- **影响**：用户最终答案主要在右侧面板，不在聊天主列；与 UI 设计中的 `BrowserResultCard` 仍有差距。
- **当前处理**：Pane 底部结果区已可用；`browser_task` 返回 JSON 给模型。
- **待办**：把 `browser:result` 事件接入 ChatTimeline，渲染答案优先、证据在后的结果卡。

## Q-23 写模式执行器的限制

- **现象**：`planExecutor` 只接受 `target.selector`；`type` 用 `Input.insertText`，对 React 受控输入可能不触发 onChange；upload 直接报不支持。
- **影响**：复杂表单/受控组件可能填不进去；计划里的 role/name 目标无法执行。
- **当前处理**：执行前要求 approval；selector 缺失/不存在直接报错，不盲点。
- **待办**：加 per-key 输入、role/name/backendNodeId 解析、upload、执行后验证与幂等账本。

## Q-24 NL 语料执行进度

- **现象**：NL-01..24 只有设计矩阵；已完成 3 条本地 fixture 探索（repo/videos/flights，3/3 completed）和 1 条真实窗口 E2E（任务启动→面板→取消）。
- **影响**：不能声称 L1-L4 任务成功率/延迟/证据完整性已全量验证。
- **当前处理**：fixture 与测试矩阵已设计；真实站点只做探索。
- **待办**：按 NL 语料扩充 fixture 场景（登录/验证码/分页/弹窗/注入），跑分级样本并记录指标；真实站点单独探索。

---

*无人值守开发遇到以上问题时：能按“当前处理”继续的就继续，需要拍板的写入本文件并停止该子任务。*
