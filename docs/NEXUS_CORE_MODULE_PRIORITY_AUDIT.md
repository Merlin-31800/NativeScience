# Nexus 核心功能模块开发优化优先级评估报告

- 日期：2026-11-04
- 审计基线：分支 `feat/artifact-market`，HEAD `6835edc`，工作区含 12 个已跟踪文件未提交改动 + 9 个未跟踪路径
- 审计方式：只读。7 个模块深度探查 + 3 个测试套件实测（typecheck / vitest / bun test）+ 关键论断逐条亲证源码
- 证据约定：所有判断附 `文件:行号`；无法验证的明确标注「待验证」

---

## 一、项目当前整体状态与审计范围

### 1.1 仓库状态（实测）

| 项 | 状态 |
|---|---|
| 分支 | `feat/artifact-market`（PR #10，base 为 #8 叠加） |
| 未提交改动 | 12 个文件，约 +228/-47 行 |
| 规模 | `src/main` 约 2.7 万行 TS，`src/renderer` 约 13.6 万行 TS/TSX，608 个源文件 |

未提交改动的实际内容（逐文件核对 diff）：

- `e2e/`（新增）+ `package.json`（新增 `@playwright/test` 与 `test:ui-e2e` 脚本）：子代理系统 UI E2E 套件（Playwright + Mock LLM Server，真实 Electron 实机驱动）
- `src/main/agent/tools/cronTools.ts:329`：1 行修复——`mailNotify === true` 改为 `typeof mailNotify === 'boolean'`，修复显式 `false` 被吞掉（原先 false 会退化为 undefined = 仍发邮件）
- `tests/mailer.test.ts`（+60）：邮件正文瘦身 + 3 个新用例
- `src/renderer/` 7 个文件：ModelSelector 思考强度四档快切（+49）、Sidebar cron 会话沉底+运行中标识（+44）、SplitRenderer pane 不可达缺陷修复（+4）等
- 噪声文件（建议清理）：`build_fun_news_deck.py`、`check_deck_fit.py`、`cron-pr-test-note.md`、`permission-check.txt`、根目录 pptx

### 1.2 测试实况（2026-11-04 实跑）

| 套件 | 结果 | 说明 |
|---|---|---|
| `npm run typecheck` | ✅ node + web 双侧零错误 | — |
| `npm run test:vitest` | ✅ 30 文件 / 174 用例全过 | **vitest.config.ts 只 include `tests/dom/**/*.domtest.*`**，即 vitest 仅覆盖 DOM 组件测试 |
| `bun test tests/`（主门禁） | ⚠️ 1267 例：1245 过 / 9 跳过 / **13 失败** / 1 错误 | 13 个失败为存量：9 个 Word 真文档套件（附件20/页眉页脚 TDD）、3 个服务器网关 WS E2E 超时（5000ms）、1 个 docx_image_search 真实 DDG 查询 |

关键结论：**主门禁长期 13 红**。Word 真文档用例与网关 E2E 超时属环境性/遗留性失败，但它们的存在让「红=真坏」的门禁信号失效——任何新回归都会淹没在这 13 个红里。

### 1.3 实现真实度总判

本次审计逐链追踪后确认：**Nexus 没有大规模的假实现**。核心链路（引擎、权限、会话持久化、子代理、自动化、市场）均为真实实现且有测试锁定。Mock 仅存在于测试注入（MockLLMProvider、mock-llm-server）和一处 fail-open 兜底（见 4.1.2）。真正的短板不在「做没做」，而在「异常路径与收尾质量」。

### 1.4 文档与源码一致性

- `docs/automation/NEXT_ROUND_*`：与源码核对一致，且诚实自标「未提交、待人工验收」「真实 SMTP 外发未验证」——文档可信。
- `docs/多Pane工作台实施计划.md`：四阶段 `[x]` 与 workspace/ 多 pane 源码一致。
- `docs/SUB_AGENT_E2E_TEST_REPORT.md`：与 e2e/ 源码一致，自标遗留项（活动徽标未 E2E 断言）。
- 唯一失真点：`tests/atomic_model_writes.test.ts` 文件名有误导——它锁的是 fileTools Write/Edit 的原子性，**不覆盖 agent-config.json 本身的非原子写**（见 4.7）。

---

## 二、核心模块清单及职责划分

按真实代码边界划分（不凑数）：

| # | 模块 | 主入口 | 职责 |
|---|---|---|---|
| M1 | Agent 核心执行引擎 | `src/main/agent/core/AgentEngine.ts`、`src/agent/core/query.ts` | 主循环状态机、流式工具执行、上下文压缩、事件流合帧 |
| M2 | 工具系统与权限/沙箱 | `src/main/agent/tools/ToolRegistry.ts`、`permissions/PermissionEngine.ts`、`sandbox/SandboxGuard.ts` | 30+ 工具注册、五步权限流水、审批闭环、MCP、Skills、斜杠命令 |
| M3 | 会话/上下文/记忆/历史 | `src/main/session/sessionStore.ts`、`agent/memory/` | JSONL 权威存储、turn journal、崩溃恢复、记忆提取与注入 |
| M4 | Sub-agent 子代理系统 | `src/main/agent/subagents/SubagentManager.ts` | 并发≤6 的独立引擎、角色解析、活动流、转录持久化 |
| M5 | Automation 定时任务 | `src/main/agent/tools/cronTools.ts`、`src/main/host/entry.ts` | cron 调度、只读缺省门、run 限制、邮件投递 |
| M6 | Artifacts 产物与市场 | `src/main/artifactMarket/marketService.ts`、`renderer/components/ArtifactCanvas.tsx` | 三层清单市场、发布流、画布编辑/版本/持久化 |
| M7 | 模型/供应商管理 | `src/main/agent/providers/ProviderFactory.ts` | 4 种 API 格式、重试链、静态模型目录 |
| M8 | 前端产品形态 | `renderer/workspace/`、`App.tsx` | 多 Pane 工作台、8 语言 i18n、审批卡、设置 |
| M9 | 远程/移动端 + 平行老树 | `src/main/remote/`、`apps/mobile`、`apps/control`、`src/server/` | 远程访问、E2EE 手机端；**`src/server`+`src/agent` 为不与桌面共享的老 cc-haha web 部署树** |

---

## 三、核心模块成熟度与评分总表

### 3.1 评分口径（重要）

五个维度均为「**该模块现在需要投入的程度**」——分数越高 = 越值得现在投入：

| 维度 | 权重 | 高分含义 |
|---|---:|---|
| D1 用户价值与核心业务重要性 | 25% | 该模块是产品核心价值所在，投入回报的基数大 |
| D2 功能缺陷与完成度缺口 | 20% | 现存缺陷多、完成度缺口大 |
| D3 对其他模块的依赖与影响范围 | 20% | 下游依赖多，修复的杠杆效应大 |
| D4 可靠性、安全性与风险 | 20% | 现存风险高，出事的代价大 |
| D5 优化成本与投入产出比 | 15% | 改动成本低、收益立竿见影 |

加权总分 = Σ(维度分×权重)，范围 1~10，**总分高 = 优先投入**。

### 3.2 评分总表

| 模块 | D1×25% | D2×20% | D3×20% | D4×20% | D5×15% | 总分 | 成熟度定性 |
|---|---:|---:|---:|---:|---:|---:|---|
| M1 Agent 核心引擎 | 10 → 2.50 | 6 → 1.20 | 10 → 2.00 | 6 → 1.20 | 8 → 1.20 | **8.1** | 架构优秀，可靠性有一处系统性硬伤 |
| M2 工具/权限/沙箱 | 9 → 2.25 | 5 → 1.00 | 9 → 1.80 | 8 → 1.60 | 6 → 0.90 | **7.6** | 功能完备，纵深防御不足 |
| M3 会话/上下文/记忆 | 9 → 2.25 | 4 → 0.80 | 8 → 1.60 | 4 → 0.80 | 8 → 1.20 | **6.7** | 全项目工程质量最佳，一个功能断头 |
| M7 模型/供应商 | 9 → 2.25 | 3 → 0.60 | 8 → 1.60 | 4 → 0.80 | 8 → 1.20 | **6.5** | 成熟，一处数据安全隐患 |
| M5 Automation | 7 → 1.75 | 5 → 1.00 | 5 → 1.00 | 6 → 1.20 | 7 → 1.05 | **6.0** | 主链路完整，三个可靠性尾巴 |
| M6 Artifacts/市场 | 6 → 1.50 | 6 → 1.20 | 4 → 0.80 | 7 → 1.40 | 7 → 1.05 | **6.0** | 功能亮眼，数据安全两条真实缺陷 |
| M4 Sub-agent | 8 → 2.00 | 4 → 0.80 | 6 → 1.20 | 4 → 0.80 | 7 → 1.05 | **5.9** | 刚完成 R10，成熟度高，两个尾巴 |
| M8 前端体验 | 8 → 2.00 | 3 → 0.60 | 7 → 1.40 | 3 → 0.60 | 5 → 0.75 | **5.4** | 已达当前阶段合理成熟度 |
| M9 远程/移动/老树 | 5 → 1.25 | 6 → 1.20 | 3 → 0.60 | 5 → 1.00 | 4 → 0.60 | **4.7** | 远程为真实现；老树是维护负债 |

> 评分不是排名赛：M8/M9 分数低说明它们**当前不需要更多投入**，而不是不重要。

---

## 四、各模块详细问题分析

### 4.1 M1 Agent 核心执行引擎（8.1，第一优先）

调用链完整且分层清晰：preload `agent:send-message`（`src/preload/index.ts:27`）→ `ipcMain.handle`（`src/main/index.ts:525`）→ `AgentHostClient`（UtilityProcess 隔离，`src/main/host/AgentHostClient.ts:91`）→ host `submitOnce`（`src/main/host/entry.ts:243`）→ `SessionManager.run`（`src/main/agent/SessionManager.ts:81`）→ `AgentEngine.runTurn`（`core/AgentEngine.ts:676`）→ `query()` 状态机（`src/agent/core/query.ts:185`）→ provider 流式 → `StreamingToolExecutor`（并发≤10，块级完成即执行）→ 事件经 `DeltaCoalescer`（33ms 合帧）回 UI。abort 路径有 `compensateMissingToolResults` 补齐悬挂 tool_use（`query.ts:811-848`），崩溃恢复有 turn journal + `recoverInterruptedTurns`（`sessionStore.ts:1517`）。

**P0 级硬伤：交互回合无墙钟超时。**
- `timeoutMs` 仅对 cron 生效（`entry.ts:67` `raceTurnOutcome`，`cronRuns.ts:121-146`）；交互回合的 maxTurns 只限轮数，不限单轮时长。
- LLM 流读取 `reader.read()` 无超时包装（`src/main/agent/providers/LLMProvider.ts:137`、`AnthropicProvider.ts:145`）——上游停滞时**主回合永久挂起**，用户只能手动 abort。
- `AgentHostClient.request()` 的 30s 超时只覆盖 IPC 往返（`AgentHostClient.ts:117`），不覆盖 turn 本身。
- 这是用户可感知的「假死」：发生率取决于 provider 稳定性，一旦发生则无自愈。

**fail-open 兜底（亲证）**：无 provider 配置时静默构造 `MockLLMProvider`（`core/AgentEngine.ts:167-169`），产出看似正常的假回复。桌面主链路总会传 providerConfig，风险在旁路入口（src/server 老树、未来 API 消费方），属「错误配置不应静默降级」的原则问题。

次要问题：`chatStream` 解析错误静默吞（`LLMProvider.ts:201` `catch {}`）；压缩失败 `.catch(() => undefined)`（`query.ts:230/863`）。

测试覆盖：`queryEngine`/`streamingExecution`/`streamingNegative`/`agentEngineNegative` 负向面是全仓库最好的；**未测**流中途停滞场景与 host 崩溃后恢复的端到端。

### 4.2 M2 工具系统与权限/沙箱（7.6）

权限引擎五步流水 deny→只读门→敏感写→规则→plan 门→Codex 矩阵（`PermissionEngine.ts:266-479`），审批闭环全链真实（`query.ts:561-581` → `ApprovalCard.tsx` → `respondApproval`）。2026-10-29 的敏感写绕过修复已确认在位（`PermissionEngine.ts:139-145` 五参数名兼容，回归测试 `tests/permission_engine.test.ts:77-99`）。MCP 用官方 SDK 三传输，r7Mcp 用**真实 node stdio server** 验证连接/重连——可信度高。

风险（按代价排序）：
1. **无 OS 级沙箱**，命令过滤仅 3 类硬模式（fork 炸弹/rm -rf //format，`SandboxGuard.ts:151-189`），其余靠 `codexPolicy.isDangerousCommand` 启发式；历史审计实测 bypass 下 `format C:` 未拦（`docs/automation/NEXT_ROUND_AUDIT.md` §4）。
2. cron allow（写）任务的 deny 名单不含 Bash（`cronTools.ts:95` 注释自认「靠指令层约束」）——定时写任务可经 Bash 重定向写任意文件。
3. bypass 模式敏感写零提示（`PermissionEngine.ts:126`，设计契约，但值得在 UI 常驻警示）。

死码：`docx_generate_image` 注册但 execute 恒抛错（`wordCloudTools.ts:188-194`）；`session_read/session_list` 导入未注册（`agent/index.ts:20`）；deprecated `ToolOrchestrator` 仍被 server 老树使用（`query.ts:30`、`src/server/index.ts:458`）。

### 4.3 M3 会话/上下文/记忆/历史（6.7）

全项目工程质量最高的模块：JSONL 权威 + SQLite 仅可重建投影（损坏自重建，`SQLiteIndexService.ts:72-86`）；每会话串行写队列 + 原子写（`sessionStore.ts:587-595, 1308-1319`）；turn journal 四类条目使崩溃后只回放 checkpoint 而非重跑工具（`turnJournal.ts:22-98`）；并发 8×10 消息有测试锁定（`session_store_concurrent.test.ts`）。压缩对齐 Codex（90% 阈值、真实 LLM 摘要、mid-turn 采样），记忆系统双通道提取+fork 整理链路完整。

**功能断头（亲证）**：全文搜索后端完整——`ipcMain.handle('session:search')`（`src/main/index.ts:644`）→ host `session.search`（`entry.ts:502`）→ SQLite FTS5（`SQLiteIndexService.ts:164-185`）——但 **preload 未暴露该通道、renderer 零调用**。后端做完了，用户用不到。

次要：`contextWindowTokens` 默认 128k 且 host 未传实际模型窗口（`ContextCompactor.ts:52`、`entry.ts:422`）——小窗口模型可能压缩过晚（待验证：设置页是否可配）；token 为字符近似估算（自认）。

### 4.4 M4 Sub-agent 子代理系统（5.9）

R9/R10 落地为真：活动流（`SubagentEngine.ts:196-232` → 环形缓冲 20）、转录持久化（`transcript.ts:48-76`，appendFileSync + 原子替换，重启磁盘还原 `entry.ts:542-572`）、spawn_agent 四节手册（`subagentTools.ts:59-65`）。权限五件套穿透 + 无审批回调 fail-closed（`SubagentEngine.ts:188-189`）。E2E 是**真实 Electron**（`_electron.launch` + 临时 userData + Mock LLM Server 注入 hang/未命中路由防假绿，`e2e/helpers.ts:77-96`、`mock-llm-server.ts:193-197`），4 场景含超时与工具失败——E2E 工程质量高。

尾巴：①无 run 级超时——LLM 流挂起的子代理永久占并发槽（上限 6，`SubagentManager.ts:25`），契约 R10 §3 有意不做，但主代理已计划加墙钟超时后此处应跟进；②转录 append 失败后 `writtenCount=-1` 永久停写该代理，仅 console.warn（`SubagentManager.ts:387-393`）；③并发 6 竞争与坏行容错未专项测试。

### 4.5 M5 Automation 定时任务（6.0）

主链路真实：60s tick + croner 匹配（`cronTools.ts:235-285`）、O_EXCL 触发锁 + pid 存活接管 + 按 id 合并（`cronTools.ts:151-195`）、runs.jsonl 裁剪 100 条、连败 5 次自动暂停且 busy-skip 不计失败（`cronRuns.ts:102-168`）、maxTurns/timeoutMs 钳制生效（`cronLimits.ts:6-25`）、NL 创建为**真实 LLM 解析** + 白名单校验降权（`naturalLanguage.ts:46-68`、`nlTaskParse.ts:102-178`）。只读缺省门 fail-closed 拦 Bash 间接写（`readonlyGate.ts:189`）。

三个可靠性尾巴：
1. **错过触发无补跑**——应用关闭期间的 cron 直接丢，全仓无 catch-up 逻辑（仅 tick 时 `cronMatchesNow`）。对「每天 9 点新闻」这类用户承诺型任务是信任损伤。
2. **硬杀进程后 runs.jsonl 残留 `running` 永不收尾**（`loadRuns` 只读不清扫，`cronRuns.ts`）。
3. **UI `cron:save` 全量覆盖写 crons.json**（`src/main/index.ts:665`）与 host 的合并写（`cronTools.ts:151-195`）存在并发覆盖窗口。

邮件链路代码完整（nodemailer QQ SMTP，`mailer.ts:125-136`），但真实外发仅文档称人工验证过——**待验证**。另：allow 任务 Bash 宽（见 4.2）。

### 4.6 M6 Artifacts 产物与市场（6.0）

市场内核（三层清单 fail-closed 校验、目录源安装、启停持久化、sha256 幂等播种、12 个 IPC 通道 + 契约测试）与发布流（信任边界校验 + 临时目录原子替换，`marketService.ts:425-459`）实现质量好。画布编辑/版本/门控/斜杠容错均真实且有 DOM 测试。

**两条真实缺陷（均亲证）**：

1. **产物持久化在 renderer localStorage**（`stores/artifactStore.ts:104-107`），配额超限（~5MB）**空 catch 静默丢**，注释自认「写失败静默跳过」。commit 6eeac3c 宣称的「重启/崩溃后产物不丢」在小产物下成立，**大产物重启即丢且用户无感知**。这与 M3 把会话做进 JSONL+原子写的工程标准严重不一致。
2. **市场安装的第三方内容在 renderer 上下文执行**：iframe `sandbox="allow-scripts allow-modals allow-same-origin"`（`components/ArtifactCanvas.tsx:844, 852, 933, 940`）。`allow-scripts + allow-same-origin` 组合使 sandbox 形同虚设（同源脚本可触达 renderer、读 localStorage——恰好藏着全部产物与会话 token 相关数据）；且安装包**正文无任何内容校验与大小限制**（`marketService.ts:285-340` 只验清单元数据）。「市场」概念一旦引入第三方内容，这从理论风险升级为真实攻击面。

小尾巴：画廊筛选按钮无 onClick（`ArtifactsGalleryView.tsx:560-566`）、favorites 只存 useState 刷新即丢（`:67-69`）、远端市场源显式拒绝（P2 占位，`marketService.ts:132`）、Electron 实机仅人工截图无自动化验收。

### 4.7 M7 模型/供应商管理（6.5）

4 种 API 格式分发（`ProviderFactory.ts:9`）、10 次指数退避重试遵守 `x-should-retry`（`providerHttp.ts:57`）、块级完成三协议信号有测试、DeepSeek 恶意 baseURL 强制覆盖有测试钉住（`providers.test.ts`）。思考强度快切（未提交）已全链接到 `body.reasoning_effort`（`LLMProvider.ts:95`；Anthropic 侧映射**待验证**）。

**数据安全隐患（亲证）**：`saveConfig` 直接 `fs.writeFile` 写 agent-config.json（`src/main/index.ts:144`），非原子——进程在写入中途崩溃/断电可损坏配置文件，用户全部 provider 配置丢失。修复是一行级 temp+rename（仓内 `fileTools`、`sessionStore`、`marketService` 已有三处同模式先例）。

次要：模型目录为静态 `MODEL_CATALOG`，无动态 `/models` 拉取。

### 4.8 M8 前端产品形态（5.4）

多 Pane 工作台四阶段真实落地（`workspace/` 7 种 pane kind、layout-store、RetainedPanel），App.tsx 已去上帝组件化，8 语言 i18n 3203 行全量类型化。审批卡、斜杠模态、cron 会话沉底等交互持续打磨中。**该模块已达当前阶段合理成熟度，不建议继续投入大资源**。薄弱项：aria-/role= 全组件仅约 32 处（无障碍基础缺失）；错误事件的 UI 呈现细节待验证。

### 4.9 M9 远程/移动端 + 平行老树（4.7）

远程侧是真实现：`RemoteService.ts`（494 行）在主进程实例化（`main/index.ts:741`），workspace realpath 白名单 + 暂停队列，`apps/control` Better Auth + PGlite + 设备证明，`apps/mobile` Expo + tweetnacl E2EE。10 个 `remote_*.nodecheck.ts` 覆盖 E2EE/auth/文件竞态/恢复。**但无实机端到端联调证据（待验证）**。

**最大的结构性问题：`src/server`（571 行）+ `src/agent/` 是老 cc-haha web 部署平行树**（bun + webhook + systemd 自动部署），桌面主应用不引用它。它维护着一份 query/引擎的**分叉副本**，deprecated `ToolOrchestrator` 只有它在用。每轮引擎改动都隐性制造两份行为漂移。该树的去留是产品决策（web 部署是否仍是目标），需要项目 owner 明确——当前状态是「没人管理但一直在产生负债」。

---

## 五、当前最值得解决的关键问题

### 5.1 最影响核心用户体验的问题（按序）

1. **交互回合无墙钟超时 → 「假死」**（M1，4.1）：用户最常见的恶性体验，无自愈路径。
2. **大产物重启静默丢失**（M6，4.6）：用户编辑了 30 分钟的 HTML 产物重启后消失，且无任何提示。
3. **门禁 13 红常态化**（全局，1.2）：开发效率与回归信号双重受损。
4. **cron 任务静默丢触发**（M5，4.5）：用户对「每天 9 点」的信任被无声辜负。
5. **配置文件损坏风险**（M7，4.7）：低概率高代价，一次损坏 = 全部模型配置重来。

### 5.2 最影响 Agent 执行可靠性的问题（按序）

1. LLM 流停滞无看门狗（`LLMProvider.ts:137`）——主回合与子代理槽位双双受影响。
2. 无 provider 配置静默落 MockLLMProvider（`AgentEngine.ts:169`）——错误配置产出假回复，污染一切下游诊断。
3. 子代理转录写失败永久停写、无告警（`SubagentManager.ts:387-393`）。
4. cron 硬杀后 `running` 状态残留无启动清扫（`cronRuns.ts`）。
5. token 字符近似估算 + `contextWindowTokens` 默认 128k 与实际模型窗口脱钩（`ContextCompactor.ts:52,107`）——小窗口模型压缩过晚的风险。

### 5.3 最值得偿还的技术债务

1. **门禁止血**：13 个存量红（9 Word 真文档 + 3 网关 WS 超时 + 1 真实 DDG）修复或显式归档（`@skip` + 归档说明），恢复门禁信号保真。
2. **平行老树决策**：`src/server` + `src/agent` 冻结或删除（需 owner 拍板）。
3. **死码清理**：`docx_generate_image`（恒抛错）、`session_read/session_list`（死导入）、`docxTools` 未注册的 9 个工具、deprecated `ToolOrchestrator`。

### 5.4 功能重复/边界不清

- 会话持久化双写路径：旧 IPC `session:appendMessage` 绕过 turn journal 直写（`sessionStore.ts:1634+`，有 activeLeafId 去重兜底，风险低但应收敛为单路径）。
- cron 配置写入双路径：UI 全量覆盖 vs host 合并写（4.5 第 3 条）。
- 搜索能力三处实现口径不一（后端 FTS5 有、preload 无、UI 无）——不是重复而是断链。

### 5.5 已达合理成熟度、不值得继续大量投入的模块

- **M8 前端体验**：多 Pane/审批卡/i18n 已够当前产品阶段，继续打磨属于锦上添花。
- **M3 会话/记忆核心**：存储与恢复已是仓库最佳工程，除搜索 UI 接线外无需新投入。
- **M4 子代理的功能面**：R9/R10 已对齐 CC 核心操作模型，先补两个尾巴再谈扩展。
- **Word/GenOffice 深度对齐**：29 个 docx_* 工具 + 多轮契约迭代的投入已显著超前于产品其他部分的成熟度，且 9 个真文档门禁长期红。建议**冻结新能力，先还门禁的债**。

---

## 六、P0～P3 优先级任务清单

> 每项含：所属模块 / 问题与证据 / 为什么现在做 / 预期改善 / 难度 / 前置依赖 / 验收标准 / 不做的后果。

### P0（必须优先）

**P0-1 交互回合墙钟超时 + 流停滞看门狗**
- 模块：M1（连带 M4）
- 问题：`timeoutMs` 仅 cron 生效（`entry.ts:67`）；`reader.read()` 无超时（`LLMProvider.ts:137`、`AnthropicProvider.ts:145`）
- 为什么现在做：这是唯一会让主功能「无自愈假死」的缺陷；子代理占槽问题（4.4①）同根同源，一起修
- 预期改善：流停滞 N 秒后 abort 并给出明确错误，UI 从「假死」变为「可理解的失败+重试」
- 难度：中（在 provider 流读取处包 Promise.race + 引擎层回合级看门狗）
- 前置依赖：无
- 验收标准：新增单测注入停滞流（可复用 e2e/mock-llm-server 的 hang 注入模式），断言回合在阈值内转为 error 终态且已流文本不丢；子代理 run 超时后释放槽位
- 不做的后果：核心体验的恶性故障持续随 provider 波动随机出现

**P0-2 Artifacts 持久化迁出 localStorage + 市场内容安全两连**
- 模块：M6
- 问题：`artifactStore.ts:104-107` 配额超限静默丢；`ArtifactCanvas.tsx:844` 等 4 处 iframe `allow-same-origin+allow-scripts`；安装包正文无校验无大小限制（`marketService.ts:285-340`）
- 为什么现在做：这是仓库仅有的两处「真实数据丢失」与「第三方内容执行面」，且市场功能刚作为 PR #10 主打，上线越早风险敞口越大
- 预期改善：产物落主进程文件（复用 M3 的 temp+rename 模式），大产物重启不丢、超限有提示；iframe 去掉 `allow-same-origin`（或按内容类型分级），安装加大小上限与内容基本校验
- 难度：中（持久化迁移要处理渲染端读写走 IPC；sandbox 收紧可能影响需要同源的特性，需逐类验证）
- 前置依赖：无
- 验收标准：>5MB 产物重启后仍在；安装超限包被拒绝且有 UI 提示；iframe sandbox 属性不再同含 allow-scripts 与 allow-same-origin；DOM 测试更新
- 不做的后果：用户数据丢失 + 市场安装恶意包可在 renderer 上下文读写 localStorage（含会话数据）

**P0-3 agent-config.json 原子写**
- 模块：M7
- 问题：`src/main/index.ts:144` 非原子 `fs.writeFile`
- 为什么现在做：一行级改动（仓内已有三处同模式先例），消除低概率高代价的用户配置丢失
- 预期改善：配置写中断不再损坏文件
- 难度：低
- 前置依赖：无
- 验收标准：单测断言写失败时旧配置完整保留（同 `session_store_concurrent` 风格）
- 不做的后果：一次断电/崩溃让用户重配全部 provider

**P0-4 测试门禁止血**
- 模块：全局工程
- 问题：bun 主门禁 13 个存量红（Word 真文档 ×9、网关 WS E2E ×3、真实 DDG ×1），长期淹没有效信号
- 为什么现在做：P0-1 及后续所有工作都依赖「红=真坏」的门禁；这批红里的网关超时可能本身掩盖着真实回归
- 预期改善：门禁恢复零红基线；网关超时若为真缺陷则顺带修复
- 难度：低～中（归档 skip 是低的；查清 3 个 WS 超时根因是中的）
- 前置依赖：无
- 验收标准：`bun test tests/` 0 fail；skip 用例带归档注释（环境依赖说明 + 复活条件）
- 不做的后果：每个后续批次都在噪声门禁上开发，回归漏检概率持续累积

### P1（高优先级）

**P1-1 Automation 可靠性三补**
- 模块：M5。补跑：应用启动时扫描 `lastFiredAt` 与 next-run 的错过窗口，标记 `missed` 并（可选策略）补跑一次；清扫：host 启动时将 runs.jsonl 残留 `running` 收尾为 `interrupted`；写路径统一：UI `cron:save`（`index.ts:665`）改为走 host 合并写。
- 为什么现在：定时任务的价值=可预期，三个尾巴都在损伤这一点；改动均为小到中。
- 验收：杀进程→重启后无 `running` 残留；关闭应用跨过触发点→重启标记 missed；UI 保存与 host 触发并发不互相覆盖。
- 不做：用户对自动化模块的信任持续流失（该模块本来就是为信任而建）。

**P1-2 会话全文搜索 UI 接线**
- 模块：M3+M8。后端三件套已存在（`index.ts:644`→`entry.ts:502`→FTS5），补 preload 暴露 + Sidebar 搜索框即可。
- 为什么现在：已完成 90% 的功能断头，接线成本低、感知收益高。
- 验收：Sidebar 搜索命中历史会话并定位消息；空态/无结果显示。
- 不做：FTS5 索引持续维护成本白付。

**P1-3 权限纵深补强（聚焦 cron 写任务与 bypass 边界）**
- 模块：M2。cron allow 任务的 deny 规则补入 Bash 或改为逐次审批（`cronTools.ts:95`）；bypass 模式在 UI 常驻「无审批」警示。
- 为什么现在：自动化（写任务）与 bypass 的组合是当前权限模型最薄的组合面。
- 验收：cron allow 任务执行 Bash 重定向写 workspace 外文件被拦截或需审批。
- 不做：无人值守场景下的静默越界写风险保留。

**P1-4 MockLLM fail-open 收紧 + 静默吞错补日志**
- 模块：M1。`AgentEngine.ts:167-169` 无 provider 配置时改为显式 throw/明确错误事件；`LLMProvider.ts:201` `catch {}` 与 `query.ts:230/863` 补 warn 日志。
- 为什么现在：与 P0-1 同属「异常路径可诊断性」，顺手批次完成。
- 验收：无配置启动得到明确错误而非假回复；日志可见压缩/解析失败。
- 不做：错误配置产出的假回复继续污染排障。

### P2（中优先级）

- **P2-1 `contextWindowTokens` 从模型目录接线**（M3/M7）：`MODEL_CATALOG` 已有窗口数据，host 创建引擎时传入（`entry.ts:422`），消除 128k 假设。难度低。
- **P2-2 子代理转录写失败重试/告警**（M4）：`SubagentManager.ts:387-393` 停写改为有限重试 + UI 徽标提示。难度低。
- **P2-3 Artifacts 体验收尾**（M6）：favorites 持久化、画廊筛选接线、版本重装冲突提示（`marketService.ts:329-337` 静默覆盖升级）。难度低。
- **P2-4 死码清理**（M2/M9）：`docx_generate_image`、`session_read/session_list`、docxTools 未注册 9 工具、`ToolOrchestrator` 随老树决策处理。难度低。
- **P2-5 WebSearch 后端加固**（M2）：DDG HTML 解析自认 best-effort（`coreTools.ts:147`），评估替换为结构化 API。难度中。
- **P2-6 无障碍基础**（M8）：关键交互组件补 aria/role（当前约 32 处）。难度中。

### P3（低优先级 / 暂缓）

- **P3-1 远端市场源（url/github/git）**（M6）：`marketService.ts:132` 显式占位。等市场内容生态有真实需求再开。
- **P3-2 移动端/control 实机联调与迭代**（M9）：桌面稳定前不扩张。
- **P3-3 OS 级沙箱**（M2）：成本高，桌面单用户威胁模型当前由规则层+审批覆盖，暂缓。
- **P3-4 动态模型列表拉取**（M7）：静态目录够用。
- **P3-5 token 用量统计（B3）**：已确认不可实现的方案，维持关闭。

---

## 七、下一阶段开发路线与批次安排

```
批次 1（可靠性止血周）         ── 可两条线并行 ──
  线A: P0-1 墙钟超时+看门狗（→顺带 P1-4 同文件批次）
  线B: P0-3 原子写 + P0-4 门禁止血（互不依赖）
  完成状态：主门禁 0 红；回合停滞自愈；配置写安全。

批次 2（Artifacts 数据安全）
  P0-2 持久化迁移 + sandbox 收紧（与批次1无代码依赖，人力富余可并行，
       但建议串行——同一渲染端组件域，避免冲突）
  完成状态：大产物重启不丢；第三方内容执行面收敛。

批次 3（自动化与检索）
  P1-1 Automation 三补 ‖ P1-2 搜索 UI（不同模块，可并行）
  完成状态：cron 可预期；历史可搜索。

批次 4（权限与尾巴）
  P1-3 权限纵深 ‖ P2-1 窗口接线 ‖ P2-2 转录告警 ‖ P2-3~4 清理项
  完成状态：无人值守写路径受控；P2 尾巴清零。

持续：P3 项冻结不动；老树决策（5.4/4.9）单独找 owner 拍板后执行。
```

串行约束：P0-2 的 sandbox 收紧应在其 DOM 测试更新后进 P2-3（同组件域）；P1-4 应与 P0-1 同批次（同一文件域，分开会产生两次冲突解决）。

---

## 八、应该暂缓、简化或删除的功能

| 对象 | 动作 | 理由（证据见） |
|---|---|---|
| `src/server` + `src/agent` 平行老树 | **决策后冻结或删除**（web 部署若非当前目标） | 双份引擎维护、deprecated 组件唯一消费者（4.9） |
| Word/GenOffice 新能力 | **冻结，先还 9 个门禁红的债** | 投入已超配于产品其他部分（5.5） |
| 远端市场源 | 暂缓 | 无内容生态需求（P3-1） |
| 移动端迭代 | 暂缓 | 桌面核心未稳（P3-2） |
| `docx_generate_image`、`session_read/session_list`、docxTools 未注册 9 工具 | 删除 | 恒抛错/死导入（4.2） |
| 根目录噪声文件（`build_fun_news_deck.py`、pptx 等 5 项） | 清理/入 .gitignore | 不属于产品（1.1） |
| 旧 IPC `session:appendMessage` 直写路径 | 收敛为 turn journal 单路径 | 双写路径（5.4） |

---

## 九、总结：当前 Nexus 最值得投入的三个方向

1. **核心链路异常自愈**（P0-1 + P1-4）：墙钟超时、看门狗、fail-open 收紧。引擎架构已经很好，缺的是「世界不完美时的行为」——这是 demo 与产品的分界线。
2. **数据安全两连**（P0-2 + P0-3）：Artifacts 迁出 localStorage、市场执行面收敛、配置原子写。仓库里仅有的「真实丢用户数据/执行第三方内容」两处都在这里，且修复成本远低于事故成本。
3. **工程信号保真**（P0-4 + 老树决策）：门禁 0 红基线 + 平行树去留拍板 + 死码清理。不做这个，后续每一批开发都在噪声里飞行。

### 直接回答四个问题

**如果下一阶段只能开发一个模块？**
M1 Agent 核心执行引擎——不做新功能，只做可靠性硬化（P0-1+P1-4）。理由：总分最高（8.1）、对所有下游模块有杠杆、当前唯一会造成「无自愈假死」的缺陷在此、且修复成本与风险均可控。

**如果只能完成三个优化任务？**
① 交互回合墙钟超时+流停滞看门狗（P0-1）；② Artifacts 持久化迁出 localStorage + iframe sandbox 收紧（P0-2）；③ bun 门禁 13 红止血恢复 0 红基线（P0-4）。三者合计消除：核心假死、真实数据丢失、第三方执行面、门禁噪声——四个都是日常会咬人的问题。

**哪些模块目前不应该继续投入开发资源？**
M8 前端体验（已达当前阶段合理成熟度）；Word/GenOffice 新能力（超配，先还门禁债）；M9 移动端迭代（等桌面稳定）；子代理功能面扩展（先补两个尾巴）；市场远端源（无生态需求）。

**Nexus 距离稳定、实用、可持续扩展的 Agent 产品，最大的差距是什么？**
不是功能广度——功能面已经足够宽（引擎/子代理/自动化/市场/远程全都有真实实现）。差距是**收尾质量与投入聚焦**：多条战线并行推进，每条线约 80% 完成度（超时尾巴、补跑缺失、localStorage 兜底、门禁 13 红、双引擎树），没有一条到 100%。下一阶段的价值最大化路径是「把已有的 80% 收到 100%」，而不是再开新战线。

---

## 附录：待验证清单

| 项 | 状态 |
|---|---|
| 真实 QQ SMTP 外发（`mailer.ts`） | 代码链路完整，仅文档称人工验证过；本审计未实发邮件 |
| Anthropic 侧 reasoning_effort 映射 | 仅确认 chat_completions 发送（`LLMProvider.ts:95`），Anthropic 映射未核实 |
| `contextWindowTokens` 设置页可配性 | 未在本次范围确认 |
| 移动端/control 实机端到端联调 | 代码与测试存在，无实机联调证据 |
| ReviewPane 数据源（真数据 vs mock） | 附录 T 称已改真数据，未复核 |
| 主进程对 artifact iframe 的 CSP/webPreferences 约束 | 未核查 BrowserWindow 配置 |
| 子代理磁盘转录坏行容错 | 无专项测试 |
