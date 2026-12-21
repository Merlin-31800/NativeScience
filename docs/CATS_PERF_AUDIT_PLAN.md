# Native Science × Cats 性能审查、基准测试与 Orca Bot 对齐计划

> **约束**：零 C 盘写入（`TEMP=TMP=D:\Temp`、`npm_config_cache=D:\Temp\npm-cache`、`PYTHONDONTWRITEBYTECODE=1`）；严禁修改 `D:\workspace\nexuscode\cats` 与 `D:\workspace\nexuscode\cats2`；所有结论必须附带 `[E3]` 实测数据，严禁凭直觉猜瓶颈。
>
> **状态更正（2026-12-21）**：旧 7-tab 工作台已退休，`CatsWorkbench` 只保留聊天路由与空态；三个零引用旧面板 `CatGroupsPanel` / `CatWorkspacePanel` / `CatAutomationPanel` 已在 J3B 删除，文中旧面板相关 PASS/缺陷记录仅按历史快照保留（表中已逐项加 J3B 注记，不代表当前生产导航存在）。Cats 活跃组件 i18n 已由 J2B/J2G/J2L 统一接入 `useCatsText()`；当前状态以 `CATS_NATIVE_SCIENCE_PLAN.md` / `HANDOFF_NEXT_SESSION.md` 顶部更正为准。历史性能实测数据不因导航面收敛而重写。

---

## 一、核心原则（先数据剖析，后立项优化）

1. **同机同模同环境基线**：在同一台 Windows 主机、同一网络出口、同一模型（`glm-5.3-flash`）下，采集 **Native Science 主聊天 / Orca Bot** 与 **Cats** 的实测延迟与资源数据，建立量化对比表（P50 / P95 / Max）。
2. **默认零开销观测口**：所有新增 stage timing 埋点受环境变量 `CATS_PERF_TIMING=1` 控制，默认关闭。
3. **显式权衡与回退路径**：每项优化必须写明 **Cons、适用边界与回退路径**，并保留原有行为一致性校验（`pytest`、`typecheck`、`vitest`、`run_batch3_e2e.mjs`）。

---

## 二、五大性能指标体系（对齐 Orca Bot）

| 维度 | 指标项 | 测量起点 → 终点 | 对标基准 |
|---|---|---|---|
| **1. 启动与就绪** | Sidecar 冷启动耗时 | `CatsSidecarManager.ensureStarted()` → 收到 `cats_ready` | Native/Orca 主进程即时可用 |
| **2. 侧边栏与列表** | `Cats` 树首屏渲染 | 点击/展开侧边栏 → `listCats + listGroups + hostMeta` 完成并渲染 | Orca `Bots` 树加载耗时 |
| **3. 对话端到端延迟** | Send ACK / TTFT / Total | 点击发送 → `POST /chat` 返回（ACK）→ 首个 `chat.delta` / `host.trace`（TTFT）→ `completed` | Native Science 主聊天 TTFT & 总耗时 |
| **4. 链路分解** | Python Sidecar 内部耗时 | `HostProviderTransport.complete`（建连 TLS、首字节、流解析、SQLite 写入）与 `CatsSidecarManager` IPC 转发 | `LLMProvider.ts` 直连耗时 |
| **5. 资源与扩展性** | 内存 / CPU / 群组接力 | 空闲常驻内存（Electron + `cats_host.py`）、长对话（50+ 消息）滚动帧率、`GroupTurn` 步间调度延迟 | Orca Bot 常驻资源与流畅度 |

---

## 三、分批推进路线（单命题微批）

### Batch P1：基准脚本与 Stage Profiling（只测不改）
- **交付物**：
  1. `D:\Temp\cats_perf_bench\` 一次性基准脚本（验证后清理临时数据，仅保留 `.md` 报告），实测 5 大维度 P50 / P95 数据。
  2. `sidecar/cats_host.py` 可选 `CATS_PERF_TIMING=1` 分段计时（只读剖析或轻量计时口），输出 `cProfile` / `calls × tottime` 热点表。
  3. 明确列出 **Cats vs Native/Orca Bot 差距 Top-5 环节**（附 `[E3]` 毫秒级数据）。
- **门禁**：产出真实实测数据报告，未经数据实证禁止进入 Batch P2 改代码。

### Batch P2：后端 Sidecar 与 IPC Top 瓶颈优化
- **候选假设（需 Batch P1 数据证实后才立项）**：
  - `HostProviderTransport._client()` 每次请求新建 `httpx.Client`（重复 DNS + TCP + TLS 握手）→ 若实测占比高，改为线程安全/连接池复用（**Cons**：需处理进程退出清理与空闲超时；**回退**：开关控制退回每次新建）。
  - `RunTraceStore` / `CatsHostMetaStore` 同步 SQLite 写入阻塞关键路径。
  - `CatsSidecarManager` SSE 逐行解析与 IPC 派发批处理开销。
- **门禁**：优化前后同条件对比压测数据 + `pytest` 44/44 + `npm run build` + `run_batch3_e2e.mjs` 全绿。

### Batch P3：前端流畅度与主对话/群聊交互对齐（对齐 Orca Bot）
- **P3-1（渲染性能）**：`CatHomeChat.tsx` 长列表 `React.memo` / 流式增量节流、请求瀑布流去重、多轮「思考→工具→再思考→正文」真实 `blocks` 时间线交错渲染（待 P1-3 数据后定界）。
- **P3-2a（群聊原生 Tab `cat_group_chat`）**：在 `layout-model.ts` / `pane-content/` / `TabBar.tsx` / `Sidebar.tsx` / `App.tsx` 注册 `cat_group_chat` 原生 Tab，点击侧边栏群组直接进入顶部原生 Tab 全屏群聊（复用 `CatGroupsPanel` 群聊消息流与接力控制；J3B：旧面板 `CatGroupsPanel` 已删除，现由当前活跃路径 `CatGroupChatPane` + `CatGroupHomeChat` 承载）。
- **P3-2b（居中新建 Cat 弹窗 + Branch/Fork）**：参考 Orca 新建 Bot 弹窗（居中模态：头像、名称、SOUL、`+ 关联项目`、`模板`），并在 `CatHomeChat` 消息底部补齐 Branch / Fork 入口；配置 Tab 统一评估 `ModelSelector`。
- **门禁**：`typecheck` + `vitest` + `npm run build` + 真机 E2E 1:1 截图核验。

### Batch P4：能力深度打通（MCP 运行时 + 输入框附件）
- **P4-1（MCP 工具注入 Cat 运行时）**：将 Native `McpManager` 已连 MCP 工具经 `CatsToolBroker` + `CatsPermissionPolicy` + `Needs You` 审批桥接进 Cat 对话。
- **P4-2（输入框附件与引用）**：为 `CatHomeChat` 接入 `+` 图片/文件附件与 `@` 工作区引用。

### Batch P5：真实用户全场景复杂操作压测与性能收口（对齐 Orca Bot 开发流）
- **覆盖 8 大真实开发场景**：① 冷启动与 `P2-2` 预热；② `NewCatModal` 连续建多角色 Cat（模板/头像/SOUL/项目绑定）+ 建群；③ 普通会话 Handoff → 多轮工具调用 + `Needs You` 审批；④ 60+ 条长对话流式 + 急停/滚动 + 10 次高频切 Tab + Branch/Fork；⑤ `cat_group_chat` `mentions_only` + `all_bots` 接力 + 流式强行中断与恢复；⑥ MCP 工具注入调用与 `read_only` 越权拦截；⑦ Cron 定时任务创建/触发 + Cat 停用/孤儿清理；⑧ 多 Tab 并发流式 + 内存/CPU/Long Task 泄漏收口。
- **分工**：`P5-1`（全链路端到端压测，Doubao-1）、`P5-2`（多 Tab 并发与群组接力/Cancel 压测，Doubao-2）、`P5-3`（长对话/切 Tab/Long Task/UX 细节审计，Doubao-3）。
- **门禁**：三路 `[E3]` 实测数据报告汇总 → 发现瓶颈立项修复（P5-Fix）→ 复测全绿。

---

## 四、Doubao 执行层分工

1. **Doubao-1（`doubao-perf-bench`）**：已完成 P1-1 基准压测；当前接单 **P3-2a（群聊原生 Tab）**。
2. **Doubao-2（`doubao-sidecar-prof`）**：已完成 P1-2 后端剖析；当前接单 **P2-1（`httpx.Client` 连接池 + SQLite 长连接）**。
3. **Doubao-3（`doubao-renderer-audit`）**：正在执行 **P1-3（前端渲染与瀑布流审计）**，完成后转入 **P3-1** 或担任独立复审。

---

## 五、微任务进度看板（实时维护）

| 微任务 ID | 所属批次 | 执行者（Handle） | 当前状态 | 实测结论 / 证据 `[E3]` | 上下文状态 |
|---|---|---|---|---|---|
| **P1-1** | Batch P1 | `doubao-perf-bench` (`term_006572bb`) | **已完成** | 产物 [bench_report.md](file:///D:/Temp/cats_perf_bench/bench_report.md)：Mock 固定流 TTFT Cats 438.5ms vs Native 260.7ms（发往 provider 前多 ~199ms），冷启动晚 826.8ms，内存 +56.5MB Private，list 非瓶颈 | 已 `/compact` 并转 P3-2a |
| **P1-2** | Batch P1 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | 产物 [sidecar_profile_report.md](file:///D:/Temp/cats_perf_bench/sidecar_profile_report.md)：Top-1 为 `httpx.Client` 每请求重建（+529.6 ms/次），冷启动 P50 2584.6 ms，`persist_run` 13.1 ms，SSE 非瓶颈 | 已 `/compact` 并转 P2-1 |
| **P1-3** | Batch P1 | `doubao-renderer-audit` (`term_3845a75f`) | **已完成** | 产物 [renderer_audit_report.md](file:///D:/Temp/cats_perf_bench/renderer_audit_report.md)：prod 60条流式 0.397ms/delta、mount 7.0ms（暂无需虚拟化）；发现 **P0 流式 delta 抢跑 POST /chat 竞态**（气泡倒置/卡 streaming） | 已 `/compact` 待接 P3-1 |
| **P2-1** | Batch P2 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `pytest` 53/53；真实 HTTPS P50 415.19→102.24ms（-75.4%），`persist_run` P50 8.05→2.01ms；带 `CATS_DISABLE_CLIENT_POOL=1` 回退与 `CATS_PERF_TIMING=1` | 已 `/compact` 待命 |
| **P2-2** | Batch P2 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `src/main/index.ts` `mainWindow.show()` 后 `setImmediate` 后台预热 `ensureStarted()`（含 `CATS_DISABLE_PREWARM=1` 回退）；`typecheck` 0 error，`catsSidecar.test.ts` 16/16 passed | 已 `/compact` 并转 P3-2b |
| **P3-1** | Batch P3 | `doubao-renderer-audit` (`term_3845a75f`) | **已完成** | R1 修 P0 竞态 + R2 `CatChatMessageRow` (`React.memo`) + R3 rAF/30ms 合帧与收窄 `aria-live` + R4 到达序 `blocks`；`typecheck` 0 error，`vitest` 3 files / 37 passed | 已 `/compact` 待命 |
| **P3-2a** | Batch P3 | `doubao-perf-bench` (`term_006572bb`) | **已完成（历史记录）** | 新增 `cat_group_chat` 原生 Tab（`CatGroupChatPane.tsx` + `CatGroupsPanel variant=fullscreen`）；`typecheck` 0 error，`vitest` 9+29+6=44 passed（J3B：旧面板 `CatGroupsPanel` 已删除，能力由当前 `CatGroupChatPane`/`CatGroupHomeChat` 承载；本行仅按历史快照保留） | — |
| **P3-2b** | Batch P3 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `NewCatModal.tsx` 居中弹窗 + `CatHomeChat` `GitBranch`/`GitFork`；`typecheck` 0 error，`vitest` 3 files / 40 passed | 已 `/compact` 待命 |
| **P4-1** | Batch P4 | `doubao-perf-bench` (`term_006572bb`) | **已完成** | Native `McpManager` 工具经 `/internal/cats/tool-catalog` + `CatsPermissionPolicy.evaluateMcp` + `Needs You` 注入 OpenAI/Anthropic 运行时；`pytest` 55/55，`vitest` 39/39，`typecheck` 0 error | 已 `/compact` 并转 P5-1 |
| **P4-2** | Batch P4 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `CatHomeChat` `fullBleed` 输入框左下角 `+` 附件（文本摘要/图片粘贴、数量与大小上限、URL 清理）；`typecheck` 0 error，`vitest` 3 files / 39 passed | 已 `/compact` 待命 |
| **P5-1a** | Batch P5 | `doubao-perf-bench` (`term_006572bb`) | **已完成（覆盖全 8 场景）** | 产物 [complex_journey_report.md](file:///D:/Temp/cats_complex_perf/complex_journey_report.md)：预热启动 3966.8ms（原 4450ms）、TTFT 122.5ms（原 438.5ms）、Total 333.6ms（原 752.4ms）、MCP 放行/拦截全通、0 error；抓出 `NewCatModal` 创建后 `provider/model` 为 `null` 致首聊失败风险 | 已 `/compact` 并转 P5-Fix2 |
| **P5-1b** | Batch P5 | — | **已并入 P5-1a 完成** | 群聊/MCP/Cron/内存收口已随 P5-1a 全量实测通过 | — |
| **P5-2** | Batch P5 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | 产物 [concurrency_relay_report.md](file:///D:/Temp/cats_complex_perf/concurrency_relay_report.md)：发现 **`[DONE]` 提前 `break` 未读完 chunked 尾致 6 流用 6 端口未复用 TCP**；群组 `all_bots` 步间 227ms 约 90% 来自 250ms 轮询；Cancel HTTP 16ms+62ms；8 流+40 GET 峰值 84.4MB WS 无泄漏 | 已 `/compact` 并转 P5-Fix1 |
| **P5-3** | Batch P5 | `doubao-renderer-audit` (`term_3845a75f`) | **已完成（历史记录）** | 产物 [ux_longrun_report.md](file:///D:/Temp/cats_complex_perf/ux_longrun_report.md)：`memo` 命中 98.78%、1x 流式 Long Task 0、切 Tab 请求 0；抓出 `CatGroupsPanel` `fullscreen` 吞掉 `notice/actionError` 与 `NewCatModal` 缺 focus trap（J3B：旧面板 `CatGroupsPanel` 已删除，相关能力由当前 `CatGroupChatPane`/`CatGroupHomeChat` 活跃路径承载；本行仅按历史快照保留） | 已 `/compact` 并转 P5-Fix3 |
| **P5-Fix1** | Batch P5 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `_drain_stream_tail` 排空至 EOF：6 次流式请求 TCP 端口 `6 → 1`（`UNIQUE=1`）；`pytest` **60/60 passed** | 已 `/compact` 待命 |
| **P5-Fix2** | Batch P5 | `doubao-renderer-audit` (`term_3845a75f`) | **已完成** | `CatsGroupRelayService.ts` 25→50→100ms 退避 + 立即 cancel 唤醒；3 步接力 `790ms → 103–110ms`（~7.5×）；`catsGroupRelay.test.ts` 9/9 passed | 已 `/compact` 待命 |
| **P5-Fix3** | Batch P5 | `doubao-renderer-audit` (`term_3845a75f`) | **已完成（历史记录）** | `CatGroupsPanel` `fullscreen` sticky 反馈条 + `NewCatModal` focus trap 与必填标记；`typecheck` 0 error，`vitest` 11+29+2=42 passed（J3B：旧面板 `CatGroupsPanel` 已删除，能力由当前 `CatGroupChatPane`/`CatGroupHomeChat` 活跃路径承载；本行仅按历史快照保留） | 已 `/compact` 待命 |
| **P5-Fix4** | Batch P5 | `doubao-sidecar-prof` (`term_ea876e44`) | **已完成** | `NewCatModal.tsx` 自动拉取 `getModels()` 回填默认可用 `provider/model/effort`（不可用优雅降级）；`typecheck` 0 error，`vitest` 13+2=15 passed | 已 `/compact` 待命 |

---

## 六、外部红队会审第一性原理裁定与 Phase P6 收口计划

> **裁定原则**：对照真实源码 `[E2]` 与实测数据 `[E3]` 去伪存真，剔除外部模型因未见源码而误判的过度设计，保留真正高 ROI 的长期稳定性与低配流畅度改进。

### 6.1 源码证伪项（明确不做，避免高风险无用功）
1. **不改写 `httpx.AsyncClient`**：经核查 `D:\workspace\nexuscode\cats\cats\runtime.py:8,744,800,978` 与 `routes_runtime.py:452-472`，Cats 所有 `transport.complete()` 均在有界 `ThreadPoolExecutor` 工作线程内同步执行，**从不运行在 FastAPI/ASGI 事件循环线程上**；且 `with client.stream(...)` 退出未读到 EOF 的流时 `httpx` 会自动 `close()` 丢弃连接，不会污染连接池。
2. **不造跨库双游标 `Last-Event-ID` 重放引擎**：前端契约为「SSE 仅通知、REST 为唯一真值」，重连/resync 已并行重拉 `getChatMessages + getHostTraces`；仅需在 `run.updated` 进入终态而缺 `usage` 时补一次轻量对账即可。
3. **不加 `RunTraceStore` 异步写队列**：`append_thinking` 本就是纯内存（`0.003ms`），仅每轮结束调一次 `persist_run`（`2.01ms`），无高频写库风暴。

### 6.2 命中真问题的 Phase P6 单命题微批（按 ROI 排序）

| 微任务 ID | 优先级 | 核心目标（单命题、≤3 核心文件） | Cons / 边界 / 回退路径 | 当前状态 |
|---|---|---|---|---|
| **P6-1** | **P0 归因** | **分进程内存归因与 3 轮循环稳态实验**（只测不改）：按 PID 拆解 `Main / Renderer / AgentHost / Python / MCP` 在 3 轮重复场景 + GC 后的内存曲线，区分“新起 4 个子进程的一次性基线”与“单调泄漏”，顺带分段拆解 Handoff 首轮 `877ms` | 只读实验零风险 | **已完成**（[p6_1_memory_handoff_profile.md](file:///D:/Temp/cats_complex_perf/p6_1_memory_handoff_profile.md)：非全进程泄漏，Main/AgentHost/MCP 完全持平，Renderer 收敛，Handoff 92.7% 为首次冷初始化，热态 82–101ms） |
| **P6-2** | **P1 流畅度** | **`MarkdownRenderer.tsx` 流式块级增量缓存**：流式期固化缓存前序已闭合段落/代码块的 `marked + DOMPurify` 结果，每帧仅解析末尾活跃块；终态做一次全文标准解析兜底，消除 4x CPU 下 `127.6ms` Long Task（Cats 与 Native 主聊天同享收益） | **Cons**：需准确识别安全块边界（未闭合围栏外双换行）；**回退**：常量/环境变量关闭增量模式即退回全文解析 | **已完成**（8.81× 提速，`vitest` 21/21） |
| **P6-3** | **P1 稳定性** | **`RunTraceStore` 有界内存 LRU + SQLite 容量/TTL 治理**：内存 `_traces` 限制最近 128 个已结束 Run（活跃 Run 不驱逐），`cats_host_traces.db` 保留最近 1000 条并截断超大单条 payload；`_drain_stream_tail` 失败显式 `response.close()` 并记 `tail_drain_ms` | **Cons**：超旧历史消息不再显示思考折叠块（正文不受影响）；**回退**：调大保留上限 | **已完成**（`pytest` 64/64） |
| **P6-4** | **P1 资源/交互** | **群聊 `GroupTurn` IPC 事件直推 + 后台空闲 `CatHomeChat` 休眠与终态对账**：`CatsGroupRelayService` 状态变更主动广播 IPC 事件替代前端 1s 常态轮询（保留低频断流兜底）；`CatChatPane` 感知 `active=false` 且无活跃 Run 时延迟释放空闲 SSE 连接，切回时重连增量刷新；`CatHomeChat` 终态缺 `usage` 时补拉对账 | **Cons**：切回休眠 Tab 有一次轻量增量对账请求；**回退**：保留原常驻 SSE | **已完成**（`vitest` 64/64） |
| **P6-5** | **P2 安全隔离** | **MCP Run 级权限/注解快照锁定与输出体积封顶**：`CatsToolBroker` 为活跃 `run_id` 锁定首次解析的工具注解快照（防中途漂移），并对返回给模型的 MCP 文本结果做安全字节上限截断 | **Cons**：超大 MCP 返回会被截断提示；**回退**：放宽单次返回上限 | **已完成**（`vitest` 19/19） |
| **P6-Fix1** | **P1 4x CPU 流畅度** | **`CatHomeChat` rAF 读写分离贴底 + `CatChatMessageRow` `content-visibility: auto`**：消除每次流式 commit 的强制同步布局（原 `825ms`）与视口外历史重排；4x CPU 下流式 Long Task **28 次 → 0 次（-100%）**，切回 74 行长 Tab Long Task 归 0 | **Cons**：依赖浏览器 `content-visibility` 占位估计（已配 8 帧 settle 对齐防跳动）；**回退**：移除样式与 rAF | **已完成**（`vitest` 43/43，E2E 通过） |


