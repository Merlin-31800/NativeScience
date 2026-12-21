# Nexus Agent 核心引擎专项审计：交互回合超时、取消与资源释放

- 日期：2026-11-04
- 审计基线：分支 `feat/artifact-market`，HEAD `de84882`（实测）
- 审计方式：**只读**。3 路并行源码勘察 + 关键论断逐条亲自读源复核（约 20 个文件关键区段）+ 1 个本地实验（Node fetch 停滞流行为实测，仅监听 127.0.0.1 随机端口，产物在系统临时目录）
- 证据约定：所有判断附 `文件:行号`；结论分四级标注——**【源码已证实】**（本人读取实现）、**【实验已证实】**（本机实测）、**【推断】**（基于证据的合理推演）、**【待验证】**（未取得证据）
- 核心问题：**当一个 Agent Turn 超时或被取消时，系统能否真正停止底层工作、正确释放资源，并将整个任务收敛到一致且可恢复的状态？**

---

## 一、审计基线与工作区保护记录

### 1.1 实测基线（2026-11-04，`git status/log` 只读实跑）

| 项 | 状态 |
|---|---|
| 分支 | `feat/artifact-market` |
| HEAD | `de84882`（feat(permissions): 对齐 ZCode——always-allow 全链路接活/guarded 档/ask 档只读免提示） |
| 已跟踪修改 | 12 个文件（`docs/agent-host/evidence/development.json`、`package.json`/`package-lock.json`、`src/main/agent/tools/cronTools.ts`、`src/renderer/` 7 文件、`tests/mailer.test.ts`） |
| 未跟踪 | 11 个路径（`e2e/`、`ui-reference/`、`test-results/`、两份审计报告、若干噪声文件等） |

### 1.2 与上一轮审计基线的差异（上轮记录：HEAD `6835edc`，12 修改 + 9 未跟踪）

1. HEAD 前进一个提交：`6835edc` → `de84882`（权限对齐 commit，与已知工作线一致）。
2. 已跟踪修改新增 `docs/agent-host/evidence/development.json`。
3. 未跟踪新增上轮产出的两份报告（`NEXUS_CORE_MODULE_PRIORITY_AUDIT.md`、`SUB_AGENT_E2E_TEST_REPORT.md`）、`ui-reference/`、`test-results/`、`tests/dom/SidebarCronSessions.domtest.tsx`。

差异全部可追溯到既有人工工作线（权限 commit + 上轮审计产物），无异常漂移。**本轮以当前真实状态为准。**

### 1.3 工作区保护承诺（已遵守）

- 全程未执行 reset / checkout / clean / stash / branch 切换；未改任何业务代码、测试、配置、现有文档；未装/升级依赖；未清理任何疑似临时文件。
- 本轮唯一写入仓库的文件：本报告 `docs/AGENT_TURN_TIMEOUT_CANCELLATION_AUDIT.md`（新建，无覆盖）。实验脚本写在仓库外临时目录。

---

## 二、当前 Agent Turn 完整执行链路

### 2.1 链路图（●=有超时保护 ⛔=无超时保护 ⊘=取消信号贯穿 ◇=取消信号未贯穿）

```mermaid
flowchart TB
    subgraph R["Renderer（ChatPane）"]
        A1["submitPrompt<br/>busy 门槛拦截 (250)"]
        A2["停止按钮 onAbort<br/>(FloatingInputDock:397 → 345)"]
    end
    A1 -- "ipcRenderer.invoke('agent:send-message')<br/>preload:26-28（无超时包装）" --> B1
    A2 -- "ipcRenderer.invoke('agent:abort', sessionId)<br/>preload:32-34" --> B2

    subgraph M["Main（index.ts）"]
        B1["ipcMain.handle('agent:send-message') :525"]
        B2["ipcMain.handle('agent:abort') :530"]
    end
    B1 -- "agentHost.call('send')" --> C1
    B2 -- "agentHost.call('abort')" --> C2
    M -- "UtilityProcess postMessage RPC<br/>● AgentHostClient.request 30s/abort 65s (117)<br/>send 只等受理，不等回合" --> H

    subgraph H["Agent Host（UtilityProcess, entry.ts）"]
        C1["submitOnce (243-365)<br/>409 忙检查(254)→同步预留(260-264)"]
        C2["dispatch('abort') (460-464)<br/>置 cancelled + manager.abort + 等 done"]
        C3["收尾 IIFE (321-362)<br/>commitTurn → 单点发布终态(344)<br/>单 finally 释放全部(352-361)"]
        C4["intercept (198-213)<br/>吞引擎原生终态事件(205)<br/>100ms 快照落盘"]
        C5["cron 路径: raceTurnOutcome<br/>● timeoutMs [10s,7200s] (cronRuns:121-146)<br/>交互路径: 无 ⛔"]
    end
    C1 --> C5
    C1 -- "manager.run" --> E1
    C2 -- "SessionManager.abort (99-105)" --> E2
    E1 -. "事件经 intercept→DeltaCoalescer 33ms" .-> C4

    subgraph ENG["AgentEngine（core/AgentEngine.ts）"]
        E1["runTurn (682+)<br/>new AbortController(723) ⊘"]
        E2["abort (622-635)<br/>abort controller + 拒审批<br/>+ 无条件 setStatus('idle')(634) ⚠"]
    end
    E1 -- "query({signal})" --> Q

    subgraph QQ["query() 状态机（src/agent/core/query.ts:185-957）"]
        Q1["while(true)：轮首查 aborted(197)<br/>maxTurns 默认 25(186,213) ● 仅限轮数"]
        Q2["provider.chatStream(...,signal)(709-740) ⊘"]
        Q3["竞态泵 Promise.race<br/>[streamPromise, waitForWake](805)<br/>abort 即时唤醒(265-266) ⊘"]
        Q4["abort 收尾 (814-853)<br/>discard+补偿合成 tool_result<br/>保留已流文本(846-848)"]
        Q5["streamError 收尾 (855-880)<br/>discard 后 return 原样 messages<br/>⚠ 部分内容/已完成工具结果不进历史"]
    end
    Q1 --> Q2 --> Q3
    Q3 -->|正常| Q6["无工具→completed(931)<br/>有工具→结果回喂下一轮(951)"]
    Q3 -->|abort| Q4
    Q3 -->|流错误| Q5

    Q2 -- "signal ⊘" --> P

    subgraph P["Provider 层（fetchWithStreamingRetry, providerHttp.ts:57-109）"]
        P1["重试链 429/408/5xx/网络错<br/>最多 10 次指数退避 ● 仅请求建立期"]
        P2["fetch(url, {signal}) ⊘<br/>AbortError 永不重试(69)"]
        P3["body 读取: reader.read() 裸循环 ⛔<br/>LLMProvider:138 / Anthropic:145<br/>Gemini:102 / Responses:85"]
    end
    P2 --> P3

    Q2 -- "baseContext.signal ⊘" --> T
    subgraph T["StreamingToolExecutor（≤10 并发）"]
        T1["siblingAbort 链父信号(62) ⊘"]
        T2["每工具 childSignal(211) ⊘<br/>无通用单工具超时 ⛔"]
        T3["discard(): queued 合成取消<br/>执行中不 await(68-82)"]
        T4["命令工具失败→级联取消兄弟(257-261)"]
    end
    T2 --> T5["Bash: ● timeout 120s/上限600s<br/>abort→taskkill 杀进程树 ⊘<br/>(commandTool:212-214,264-279)"]
    T2 --> T6["MCP: ● 默认30s (connection:14)<br/>WebFetch/Search: ● 15s (coreTools:86,140)<br/>Write/Edit/Read: ⛔ 无超时无信号检查"]
    T2 --> T7["后台任务: 独立于 query 信号 ◇<br/>(taskTools:7-8) 仅 TaskStop/dispose 可停"]

    T2 -- "Agent 同步委派" --> S1
    T2 -- "spawn_agent 后台" --> S2
    subgraph S["SubagentManager（≤6 槽）"]
        S1["Agent 工具: raceWaitWithAbort<br/>父 abort→interrupt 子 ⊘ (agentTool:88-91)"]
        S2["spawn_agent: 独立 AbortController ◇<br/>父取消不级联 (233) ⚠"]
        S3["startRun: race [engine.run, abortToReject]<br/>● 仅限 maxTurns=15(SubagentEngine:88)<br/>⛔ 无墙钟 (284-294)"]
        S4["槽位: completed 占槽至 close<br/>非终态→自动 close(102-105)"]
    end

    C3 -- "终态 status_change / turn_snapshot<br/>→ 'agent:event-batch'" --> U["UI 状态机<br/>ChatPane:168-184<br/>completed/error/idle=终态"]
```

### 2.2 分层职责与实测行为（均【源码已证实】）

| 层 | 文件 | 超时能力 | 取消能力 |
|---|---|---|---|
| Renderer → Main IPC | `preload/index.ts:26-34` | 无（Electron invoke 无内置超时，也未自建） | 经 `agent:abort` 触发下层取消 |
| Main ↔ Host RPC | `AgentHostClient.ts:113-122` | ● 30s（`send` 只等受理不受影响）；`abort`/`shutdown` 65s | —（本层不执行业务） |
| Host 回合编排 | `entry.ts:243-365` | ⛔ 交互回合无墙钟；● 仅 cron 路径 `raceTurnOutcome`（`entry.ts:61,67`） | 取消即时：abort → `turn.cancelled` + `manager.abort`（460-464） |
| 引擎回合 | `AgentEngine.ts:669-888` | ● 仅轮数上限 maxTurns（默认 25，`query.ts:186`） | ⊘ 每回合 `AbortController`（723），abort 即时事件驱动 |
| query 状态机 | `query.ts:185-957` | ⛔ 无单步/回合墙钟 | ⊘ 轮首检查(197)、竞态泵即时唤醒(805)、收尾补偿(814-853) |
| Provider 请求建立 | `providerHttp.ts:57-109` | ● 仅重试链（无 connect 超时）；AbortError 不重试 | ⊘ signal 透传 fetch |
| Provider 流读取 | 4 处 `reader.read()` | ⛔ **零超时**（详见 Q2） | ⊘ abort 使 fetch 中断 → read 抛错 |
| 工具执行 | `StreamingToolExecutor.ts` | ⛔ 无通用层超时；个别工具自带（见 §三） | ⊘ siblingAbort 链；命令工具失败级联 |
| 子代理 | `SubagentManager.ts` | ● 仅 maxTurns=15；⛔ 无墙钟 | ◇ 仅 Agent 同步工具级联；spawn_agent 后台不级联 |
| 持久化 | `sessionStore.ts:1404-1478` | ⛔ `enqueueSession` 队列无超时 | beginTurn 未终态检查(1420)/commitTurn 幂等(1465) |
| UI | `ChatPane.tsx:168-184` | 无 | 终态集合 `{completed,error,idle}` 触发收尾 |

---

## 三、现有超时与取消机制盘点

**超时机制（全部 12 处【源码已证实】）：**

| # | 机制 | 位置 | 覆盖对象 | 不覆盖 |
|---|---|---|---|---|
| 1 | cron `timeoutMs` 墙钟（`raceTurnOutcome`→真实 abort） | `cronRuns.ts:121-146`、`entry.ts:61,67`、钳位 `cronLimits.ts:20-25` [10s,7200s] | 仅自动化回合 | **交互回合** |
| 2 | Main↔Host RPC 30s（abort/shutdown 65s） | `AgentHostClient.ts:117` | IPC 往返（`send` 只等受理） | Turn 本身 |
| 3 | Bash 工具 timeout | `commandTool.ts:188-194,212-214` 默认 120s 上限 600s，超时杀进程树 | 单条 Bash | 其他工具 |
| 4 | MCP 调用 30s | `mcp/connection.ts:14,105-106` | connect/listTools/callTool | 非 MCP 工具 |
| 5 | WebFetch/WebSearch 15s | `coreTools.ts:86,140` | 这两个工具 | — |
| 6 | docx 桌面反向 RPC 65s | `entry.ts:137` | docx 工具的桌面能力调用 | — |
| 7 | wait_agent 30s（钳 [10s,1h]） | `subagentTools.ts:135-141` | 等待子代理 | 子代理自身执行 |
| 8 | Agent 工具等待上限 1h | `agentTool.ts:82` | 同步委派等待 | 子代理自身执行 |
| 9 | 无人值守审批看门 10min 自动拒绝 | `entry.ts:170,194` | cron 会话审批挂起 | 交互审批（等用户，合理） |
| 10 | maxTurns：引擎默认 25 / 子代理 15 / cron 可配 [1,100] | `query.ts:186`、`SubagentEngine.ts:88`、`cronLimits.ts:11-17` | 轮数 | **时长** |
| 11 | Glob/Grep 30s、Grep 命令类内建 | `globGrepTools.ts:20` | 搜索工具 | — |
| 12 | **ai-provider 栈 watchdog（60s 连接/180s 空闲）** | `src/packages/ai-provider/watchdog.ts:8-69` | **仅 Word AI / codex-app-server 栈（栈 B）** | **主 Agent 栈（栈 A）——ProviderFactory 四个 provider 均不经过它** |

**取消机制（【源码已证实】完整链路）：**

```
ChatPane.handleAbort (345-351)
→ preload abort(sessionId) (index.ts:32-34)
→ ipcMain.handle('agent:abort') (main/index.ts:530)
→ host dispatch('abort') (entry.ts:460-464)：置 turn.cancelled + manager.abort
→ SessionManager.abort (99-105)：engine.abort() + clearApprovals
→ AgentEngine.abort (622-635)：currentAbortController.abort()（幂等，624-626）
   → query 竞态泵即时唤醒（query.ts:265-266,805）
   → fetch 中断（providerHttp.ts:69 AbortError 不重试）
   → StreamingToolExecutor.siblingAbort 级联（:62）
     → Bash onAbort → terminateProcessTree（Windows taskkill /PID /T /F，ProcessSupervisor.ts:48-68）
   → pending 审批全部 resolve(false)（629-632）
→ query abort 收尾（query.ts:814-853）：discard + 补偿合成 tool_result + 保留已流文本
→ host 收尾 IIFE：commitTurn（部分内容落盘）→ 单点发布 status_change:'idle' → 单 finally 释放回合槽
```

取消是**同步触发、事件驱动**（非轮询）。Host 崩溃另有兜底：`AgentHostClient.ts:62-78` 拒绝全部 pending RPC、给所有 active 会话补发 `status_change:'error'`、自动重启（≤3 次）。

---

## 四、六类异常场景分析

### 场景 A：LLM 永不返回（请求后无任何响应）

**结论：确认为 P0「假死」，无自愈路径。**

- Agent Turn 最大执行时间：**不存在**。`timeoutMs` 仅 cron 路径传入（`entry.ts:61`）；交互回合的 `submitOnce` 不传 → `clampTimeoutMs(undefined)` 返回 undefined → 不限时（`cronLimits.ts:20-25`）。maxTurns 只限轮数不限时长（`query.ts:213`）。
- 流建立后 `reader.read()` 无超时（4 处，见 Q2）。**【实验已证实】**（Node v24.16.0，Electron 34.5.8 内嵌 Node 20 同族 undici）：服务端发首 chunk 后永久静默，`reader.read()` **30 秒后仍悬挂**——不存在短超时兜底。undici 默认 `bodyTimeout≈300s`（约 5 分钟，【推断】，基于 undici 文档默认值；UtilityProcess 内嵌 Node 的精确行为标【待验证】）可能在真死连接上做最后兜底，但即便触发也是**5 分钟无提示假死 + 原始异常**，且——
- **keepalive 使兜底完全失效**：**【实验已证实】**上游每 2s 发 SSE 注释行时，`read()` 持续正常返回、循环永不退出。生产网关普遍有 keepalive/心跳字节，「连接活着但内容死了」的场景 undici 永远不会超时。
- UI 表现：永久 `thinking`，无错误、无恢复；唯一出路是用户手动点停止（该链路完好）。
- 资源：回合槽占用（`turns` Map，409 拒新消息）；若子代理在跑则并发槽同占；Promise 悬挂（streamPromise 永不 settle）。

### 场景 B：已返回部分内容后流停止

**结论：同场景 A 根因；手动取消可保内容；错误路径存在内容丢失缺口（Q4）。**

- 无流读取超时（同 A）。部分文本已通过 `message_delta` 事件到达 UI（`query.ts:718-722`），host 侧 chatReducer 已累积（`entry.ts:207-211` 每 ≥100ms 快照落盘）——所以**部分内容不会因停滞而丢失**，卡的是「回合无法收敛」。
- 用户 abort 时：明确保留已流文本（`query.ts:846-848` 注释 "Stream never resolved: keep the partial text..."），以 aborted 落盘。**【源码已证实】**
- 若连接被硬断（RST）：**【实验已证实】** `read()` 抛 `TypeError: terminated` → streamPromise reject → streamError 路径（`query.ts:855-880`）→ turn 以 `error` 终态结束、UI 恢复可发消息。**这条自愈只对「真断连」有效，「静默停滞」无效。**
- 缺口 Q4：streamError 路径 return 的是原始 `messages`（不含已流文本、不含已完成工具结果）——UI 历史里有（host reducer 落盘），但 **model-checkpoint 不含** → 下一轮模型上下文与 UI 显示不一致。abort 路径则两者都保留，两条路径行为不一致。

### 场景 C：工具执行过程中超时/取消

**结论：信号贯穿工具层（Bash 可真杀）；存在「副作用完成但结果丢失」的状态污染缺口（Q7）；无通用单工具超时。**

- 超时信号传递：Bash **支持**——自带 timeout（默认 120s 上限 600s，`commandTool.ts:212-214`）+ abort 双路径都 `terminateProcessTree`（264-279；Windows `taskkill /PID /T /F` 杀整树，ProcessSupervisor.ts:48-68）。MCP/WebFetch/Search/docx 各有层超时。**其余工具无层超时**：`fileTools.ts` 全文不引用 `signal`（grep 0 命中），ToolRegistry/StreamingToolExecutor 无通用超时层。
- 不可取消工具（Write/Edit/Read）：abort 时 `executor.discard()`（`StreamingToolExecutor.ts:68-82`）——**执行中的 `tool.promise` 不被 await**；signal 无感的工具把文件**写完**（副作用照常发生），但结果被丢弃，query 用 `compensateMissingToolResults` 补合成 `'Execution cancelled by user.'`（`query.ts:101-131,822-830`）→ **模型与用户看到「已取消」，磁盘上文件却已写**。无重复执行风险（discard 后 addTool 直接合成取消结果，:85-98），但存在状态认知不一致。
- 工具晚 settle：query 已返回，`onSettled→wake()` 唤醒一个无人 await 的 promise——静默丢失，**不会**改写已结束的 Turn（AgentEngine 已取 `terminal.messages`）。**【源码已证实】无「已完成 Turn 被晚到工具结果改写」的路径。**
- 后台 Bash（run_in_background）：**有意独立于 query 信号存活**（`taskTools.ts:7-8` 注释明示），仅 TaskStop / `stopAllBackgroundTasks` / 会话 dispose 可终止——abort 回合不会杀已在后台注册的命令（披露语义，非缺陷，但用户需知）。

### 场景 D：用户主动取消

**结论：链路完整、即时生效、内容保留、槽位释放——这是全链路质量最好的部分。一个显示层缺口（Q3）。**

- 立即生效：AbortController 事件驱动唤醒（非轮询），见 §三取消链路。流等待中：竞态泵被 abort 唤醒即退出（`query.ts:797,805`）。工具执行中：Bash 被杀树；无感工具副作用完成（见 C）。
- 并发槽位释放：host 收尾单 finally 覆盖全部 reason（`entry.ts:352-361`：approvals/conflicts/`turns.delete`/settle）；提交阶段失败走 catch 同样释放（:364）。**无泄漏路径。**
- 已生成内容保留：aborted 仍 `commitTurn`（:342），部分文本 + 已完成工具对落盘；host 崩溃另有 `recoverInterruptedTurns` + `sealInterruptedMessage` 封口（`sessionStore.ts:1517-1538`）。
- 取消后可立即开始下一轮：UI 收 `status:'idle'`（ChatPane 终态集合放行）；host 回合槽已删；引擎状态 idle 在允许列表（`AgentEngine.ts:695`）；持久层 `beginTurn:1420` 检查的是 journal 无未终态 turn——aborted 已 commit，不阻塞。**【源码已证实】**
- 缺口 Q3：`engine.abort()` 末尾**无条件** `setStatus('idle')`（`AgentEngine.ts:634`）。迟到 abort（如回合刚完成后停止按钮竞态、或 abort 指定了不在 `turns` 的会话——`entry.ts:462` 仍会 `manager.abort`）会把引擎状态从 completed/error 翻成 idle 并多发事件；此时 turn 已删、`intercept` 放行（:203-204 `if (!turn) return event`），事件直达 UI。影响限于显示层（completed 变 idle），无持久化污染。

### 场景 E：主 Agent 超时/结束，Sub-agent 仍在执行

**结论：两种子代理生命周期语义不同——同步 Agent 工具有级联，spawn_agent 后台完全独立（有意设计），且子代理无墙钟。**

- AbortSignal 传递：每条子代理 record **独立 AbortController**（`SubagentManager.ts:233`），注入子引擎（:259）。父回合 signal **不直接**传给子级。
- 级联取消：仅 **Agent 同步委派工具** 有——`raceWaitWithAbort`（`agentTool.ts:34-51`）父 abort → `manager.interrupt(agent_id)`（:88-91）→ 子 controller abort → 子 query 在下一检查点退出，且非 completed 立即 close 释放槽位（:102-105）。
- **spawn_agent 后台子代理：父回合超时/取消/结束后继续运行**（无任何级联；终态通知经 `queueSubagentNotification` 排队，在**下一个** turn 的模型请求边界注入，`AgentEngine.ts:387-391,801` / `main/agent/index.ts:159`）。注释与契约明示这是有意的跨回合后台语义（1:1 Codex）。后果：主回合已失败/超时，后台子代理仍消耗 LLM 调用与并发槽（≤6，`SubagentManager.ts:223-225`；completed 占槽至显式 close——Codex 语义）。**晚到结果不会污染已结束的父 Turn**（排队注入下一 turn），一致性无破坏，但资源失控可能：配合场景 A 的停滞（子代理流同样无超时），一个停滞子代理可**永久占一个并发槽**。
- 子代理超时：仅 maxTurns=15（`SubagentEngine.ts:88`），**无墙钟**（`startRun` 只 race abort，`SubagentManager.ts:284-294`）。abort 赢得 race 后 engine.run 仍在后台跑到下一检查点（close 注释 :560-563 明示）。
- 转录/状态一致性：子代理有独立磁盘转录（R10），interrupt 后状态落 `interrupted`，与父回合终态各自独立、互不污染。**【源码已证实】**

### 场景 F：超时与正常完成竞争

**结论：核心收敛结构是健全的（多层等效「只结束一次」守卫）；两个二阶缺口（Q3 迟到 abort、Q9 finishRun 无幂等锁）均非数据级污染。**

现有守卫【源码已证实】：
1. `done` Promise 天然单 resolve + 收尾 IIFE 单次线性执行（`entry.ts:261-263,321-362`）；
2. `commitTurn` 幂等（`sessionStore.ts:1465` `if (turn.committed) return`；interrupted 不可再 commit :1466）；
3. `beginTurn` 拒绝并发未终态 turn（:1420）；
4. 引擎单飞（`AgentEngine.ts:671-674`）+ host 409（`entry.ts:254`）；
5. **单一终态发布者**：引擎原生终态 `status_change` 被 `intercept` 吞掉（`entry.ts:205`），终态仅由收尾代码发布一次（:344）——从结构上消灭了「双终态/终态覆盖」。

竞争逐项：
- cron 超时 vs 完成：`raceTurnOutcome` 完成先到即 `clearTimeout`（`cronRuns.ts:135-138`）→ 不会双写；超时先到 → 真实 abort，run 记 `timed_out`、turn 以 aborted 落盘，**各写一次、语义自洽**（`entry.ts:67-77`）。
- 同 tick 极端序（turn 已删后 onTimeout 仍 abort）：落到 Q3——引擎状态被翻成 idle，仅显示层。
- 工具完成 vs 用户取消：见场景 C，无重复结束。
- `finishRun`（`cronRuns.ts:53-99`）可对已终态 run 再改写（无幂等锁）——当前唯一调用点 `submitCronRun` 单次收割，为 latent 风险（Q9）。
- 【待验证】理论窗口：`commitTurn`/`enqueueSession` 底层 fs 挂死时回合槽永不释放（该会话永久 409、UI 停 thinking）——store 队列无超时、无看门狗覆盖（`sessionStore.ts:587-595`）。host 活着而 fs 挂死是极小概率，但一旦发生无自愈。

---

## 五、已确认问题及源码证据

> 编号 Q1-Q12。每条含：位置 / 现行为 / 触发条件 / 用户可见影响 / 技术风险 / 修复方向。全部标注证据级别。

### Q1【源码已证实】交互回合无墙钟超时
- **位置**：`entry.ts:61,67`（timeoutMs 仅 cron 提交链传入）；`cronLimits.ts:20-25`（undefined=不限时）；`query.ts:186,213`（maxTurns 仅限轮数）。
- **现行为**：交互回合可无限时运行；唯一上限是轮数 25。
- **触发**：任何单轮卡死（最典型即 Q2 流停滞）或工具/循环打转。
- **影响**：UI 假死无自愈；回合槽被占（该会话 409 无法发新消息）。
- **修复方向**：方案 §七-1 L2。

### Q2【源码已证实 + 实验已证实】主 Agent 栈流读取零超时；仓内现成 watchdog 未复用
- **位置**：`LLMProvider.ts:138`、`AnthropicProvider.ts:145`、`GeminiProvider.ts:102`、`ResponsesProvider.ts:85` 四处 `while(true) reader.read()` 裸循环；`providerHttp.ts:57-109`（仅重试，无 connect/read 超时）；`ProviderFactory.ts` 确认主栈不经 watchdog。对照：`src/packages/ai-provider/watchdog.ts:8-69` 已有完整实现（60s 连接/180s 空闲、父信号联动、AiTimeoutError），其注释原文即描述本问题（"silently stalled connection ... leaves the request pending forever and the UI stuck busy"），但仅被栈 B（Word AI/codex-app-server）使用。
- **实验证据**：真停滞 `read()` ≥30s 悬挂（无短超时兜底）；keepalive 假活流永不超时；硬断连以 `TypeError: terminated` 正常浮出（走 streamError，有自愈）。
- **触发**：上游网关/代理静默丢连接、LLM 服务卡死、VPN/防火墙半开连接。
- **影响**：主回合与子代理双双永久挂起（子代理共用同一 provider 层）。
- **修复方向**：方案 §七-1 L1。

### Q3【源码已证实】engine.abort() 无条件 setStatus('idle')——迟到 abort 翻转终态
- **位置**：`AgentEngine.ts:634`；触发路径 `entry.ts:460-464`（abort 不校验回合存在）+ `entry.ts:203-204`（turn 已删时 intercept 放行事件）。
- **现行为**：回合完成/失败后的一次 abort 调用把状态翻成 idle 并广播。
- **触发**：完成与停止按钮的竞态；对已结束会话发 abort（远程/自动化链路均可能）。
- **影响**：显示层终态翻转（completed→idle），无持久化污染；但违背「终态不可被普通异步回调覆盖」原则。
- **修复方向**：abort 内增加活动回合检查（一行级守卫）。

### Q4【源码已证实】streamError 路径丢弃部分内容与已完成工具结果（与 abort 路径不一致）
- **位置**：`query.ts:876-879`（`return { reason:'error', messages }` 原样返回）；对照 abort 路径 `:833-851`（保留 streamedContent + 工具对）。
- **现行为**：流中途出错时，模型历史（conversationHistory / model-checkpoint，`entry.ts:342`）不含已流出文本与已完成工具结果；UI 历史含（host reducer）。
- **触发**：网络中途断连、服务端 5xx 中断流、（未来接入 watchdog 后的）超时。
- **影响**：下一轮模型上下文与 UI 显示分叉；已完成工具的产出对模型不可见。
- **修复方向**：Batch 2 对齐 abort 路径的保留语义。

### Q5【源码已证实】spawn_agent 后台子代理不受父回合取消级联，父结束后继续消耗资源
- **位置**：`SubagentManager.ts:233`（独立 controller）；级联仅存在于 Agent 同步工具（`agentTool.ts:88-91`）；`engine.addDisposer(closeAll)` 仅会话 dispose 时收尾（`main/agent/index.ts:180-182`）。
- **现行为**：主回合超时/取消/失败后，后台子代理继续调用 LLM、占用并发槽；其终态通知排队注入下一 turn。
- **触发**：spawn_agent 后主回合被取消/超时。
- **影响**：资源失控面（配合 Q2/Q6 可长期占用）；「父已失败子仍在跑」的心智负担。属**有意设计**（跨回合后台语义，1:1 Codex），是否改变是产品决策。
- **修复方向**：方案 §七-4（决策项 D2）。

### Q6【源码已证实】子代理无墙钟超时；停滞子代理永久占并发槽
- **位置**：`SubagentManager.ts:284-294`（仅 race abort）；`SubagentEngine.ts:88`（maxTurns=15 仅限轮数）；槽上限 6（`:223-225`）。
- **影响**：一个流停滞的子代理永久占 1/6 并发槽，无自愈。
- **修复方向**：L1 修复后停滞自愈自动惠及子代理（共用 provider）——大部分场景消解；可选再补 role 级墙钟。

### Q7【源码已证实】不可取消工具：abort 后副作用照常完成，结果被合成消息替代
- **位置**：`StreamingToolExecutor.ts:68-82`（discard 不 await 在跑工具）；`fileTools.ts` 全文无 signal 引用（grep 0 命中）；补偿 `query.ts:101-131,822-830`。
- **现行为**：Write/Edit 执行中用户取消 → 文件**已写**，会话记录 `'Execution cancelled by user.'`。
- **影响**：磁盘状态与会话认知不一致（模型不知文件已变）；无数据损坏（写入本身原子，`replaceDurably`），属认知一致性缺陷。
- **修复方向**：Batch 2/3 可选「短宽限窗收真实结果」或至少在合成结果中注明「工具可能已完成」。

### Q8【待验证】commitTurn/enqueueSession 挂死无看门狗 → 回合槽永久占用
- **位置**：`sessionStore.ts:587-595`（串行队列无超时）；`entry.ts:342`（收尾 await commitTurn，此后才删回合槽 :360）。
- **触发**：fs 层挂死（磁盘故障/杀毒锁文件极端场景）——概率极低。
- **影响**：该会话永久 409、UI 停 thinking，无自愈（host 崩溃兜底不覆盖「host 活着 fs 挂死」）。
- **修复方向**：Batch 3 可选：store 操作级超时或收尾阶段看门狗。

### Q9【源码已证实】finishRun 无终态幂等锁
- **位置**：`cronRuns.ts:53-99`（按 runId 改写 JSONL，不校验当前状态）。
- **现行为**：对已终态 run 再次 finishRun 会覆盖。当前唯一调用点 `submitCronRun` 单次收割，无实际双写路径——**latent**。
- **修复方向**：一行幂等守卫（读到的状态非 running 即 return），随 Batch 2 顺手。

### Q10【源码已证实】取消的 UI 语义与 abort IPC 等待
- **位置**：`entry.ts:344`（取消发布 `status:'idle'`，与「空闲」同色，无独立 cancelled 态）；`AgentHostClient.ts:117`（abort RPC 等 `turn.done`，65s 超时）。
- **影响**：用户无法从对话流区分「已取消」与「正常空闲」（转录里可从 reason 区分）；`turn.done` 挂死（Q8）时 abort promise reject、按钮无反馈。
- **修复方向**：P3 产品决策（是否需要 cancelled 显示态）。

### Q11【已处理 · batch J2N】preload `abortAgent()` 已删除，统一为 `abort(sessionId?)`
- **历史背景**：原 `preload/index.ts` 的 `abortAgent()` 为死代码且无 sessionId → host 侧中止**全部**会话（`entry.ts:461`）；渲染层零调用（grep 证实）。无直接危害，但未来误用会「一键取消所有会话」。
- **处理结果（batch J2N）**：
  - `src/preload/index.ts` 与 `src/shared/types.ts` 的 `IElectronAPI` 均已移除 `abortAgent`；`abort: (sessionId?: string) => Promise<void>` 改为必需字段并成为唯一取消入口，内部调用 `ipcRenderer.invoke('agent:abort', sessionId)`。
  - 唯一脚本调用方 `scripts/ai-browser-corpus-run.mjs` 已从 `abortAgent()` 改为 `abort()`。
  - `src/main/index.ts` 的 `agent:abort` handler 语义保持不变：缺 `sessionId` 仍为全局中止；本批不引入 `abortAll` 新协议。
  - 新增 `tests/node/PreloadSurfaceContract.test.ts` 静态契约测试覆盖清理结果，`src/**` 生产代码 `abortAgent` 命中已为 0。

### Q12【源码已证实】异常路径可观测性不足
- **位置**：`LLMProvider.ts:201`、`AnthropicProvider.ts:210`（SSE 解析错误 `catch {}` 静默）；无超时/停滞相关事件类型与日志；`providerHttp.ts:76-79` 重试有日志但 body 阶段无。
- **修复方向**：Batch 3 补 warn 日志 + watchdog 触发事件。

---

## 六、P0-P3 风险清单

| 级别 | 问题 | 一句话 |
|---|---|---|
| **P0** | Q1 + Q2 | 交互回合无墙钟 + 流读取零超时 → 核心体验「无自愈假死」，子代理槽位连带失控；发生率随 provider 波动，一旦发生只能手动 abort |
| **P1** | Q3 | 迟到 abort 翻转终态（违背终态不可覆盖原则，影响显示层） |
| **P1** | Q4 | streamError 丢弃部分内容 → 模型上下文与 UI 分叉 |
| **P1** | Q5 + Q6 | 子代理无墙钟 + 后台子代理不受父取消级联 → 资源失控面（部分为有意设计，级联是决策项） |
| **P2** | Q7 | 不可取消工具副作用完成但结果被「已取消」替代 → 状态认知不一致 |
| **P2** | Q8 | 收尾挂死无看门狗（理论窗口，概率极低） |
| **P2** | Q9 | finishRun 无幂等锁（当前调用点安全，latent） |
| **P2** | Q12 | 停滞/超时/解析错误可观测性不足 |
| **P3** | Q10 | 取消无独立显示态；abort IPC 长等待无反馈 |
| **P3** | Q11 | ~~abortAgent 死代码的全局中止陷阱~~ 已清理（batch J2N，统一 `abort(sessionId?)`） |

**未发现的问题类**（审计正面结论）：取消信号贯穿主链路（引擎/流/工具/Bash 进程树）【源码已证实】；回合槽与并发槽在三条终态路径上均释放【源码已证实】；终态单点发布 + 幂等提交结构健全【源码已证实】；UI 显示超时 ≠ 底层停止的担忧不成立——引擎层 abort 是真实信号传导到 fetch 与进程树，非仅 UI 动作。

---

## 七、推荐技术方案（最小、可靠、可测试）

### 7.1 超时机制放在哪里——两层分工，不在多处重复

| 层 | 是否加 | 理由 |
|---|---|---|
| **L1 Provider 流读取层（核心修复）** | **加 idle watchdog** | 「停滞」只有在读循环处才能度量（两次数据之间的间隔）；turn 层无法区分「长思考合法静默」与「死流」。且一处修复同时覆盖主回合与全部子代理（共用 provider）。**仓内已有现成实现**：`src/packages/ai-provider/watchdog.ts`（60s 连接/180s 空闲、父信号联动、AiTimeoutError、180s 值经 Word AI 链路实战校准——其注释记载 60s 曾误杀长思考代）。做法：在 `src/main/agent/utils/` 落同构轻量实现（~50 行，避免跨包耦合）或直接提取共享；四个 provider 的 `reader.read()` 循环经 watchdog 包装，每读到字节 `touch()` 重臂；超时 abort → fetch 中断 → 现有 streamError 路径自然收尾（已验证该路径存在）。空闲阈值默认 180s + env `NEXUS_STREAM_IDLE_TIMEOUT_MS` 覆盖。
| **L2 Turn 墙钟（保险层）** | **加，但默认宽松/可配** | 防「假活打转」（keepalive 假活流 L1 防不住，【实验已证实】）与整体失控。**复用已验证的 cron 机制**：`raceTurnOutcome`（`cronRuns.ts:121-146`，到点真实 abort）从 cron 路径推广到 `submitOnce`（交互可选传 timeoutMs；默认策略见决策项 D1）。与 L1 不重复：L1 管「秒~分钟级停滞自愈」，L2 管「总预算」。
| **L3 工具执行层** | **不加通用超时** | bash/MCP/WebFetch/docx/wait_agent 已各有；Read/Write/Edit 等本地快操作加超时弊大于利。仅补文档与 Q7 语义标注。
| **L4 IPC 层** | **不动** | 30s/65s 只管 RPC 往返，`send` 只等受理，语义正确。

### 7.2 如何实现真正的取消——链路已完整，补两个守卫

现有取消链（§三）已把信号真实传导到 fetch 中断与进程树杀灭，无需重构。补：
1. **Q3 守卫**：`AgentEngine.abort()` 仅在存在活动回合（`activeRun` 或 `currentAbortController`）时执行 setStatus；无活动回合时只清审批 earlyResponses，不广播 idle。
2. **级联取消（决策项 D2）**：若决定父回合终止时级联，实现极小——`SubagentManager` 增加 `interruptNonTerminal()`（遍历 records 对 pending/running 调 interrupt），在 host 收尾 finally（`entry.ts:352-361`）按策略调用（建议：仅超时路径级联；用户手动取消保留后台，尊重跨回合语义）。
3. **不可取消工具的降级策略（明确写死）**：discard 语义保持「不等待副作用」，但合成补偿结果文案从 `'Execution cancelled by user.'` 升级为注明「工具可能已在后台完成副作用，请以文件系统实际状态为准」（一行改动，消除 Q7 的认知陷阱）；可选增强（Batch 3）：discard 后对在跑工具 `Promise.race([promise, timeout(3s)])` 收真实结果。

### 7.3 如何保证 Turn 状态一致——不加新状态，加三条规则

现状模型：引擎 `AgentStatus`（idle/thinking/tool_executing/awaiting_confirmation/error/completed，`shared/types.ts:3-9`）+ 回合终态 reason（completed/aborted/max_turns/error，`query.ts:90-94`）+ run 层独立枚举（succeeded/failed/skipped/cancelled/timed_out）。**评估：不新增状态**。理由：host 已是唯一终态发布者（intercept 结构），UI 以 idle 表达取消与空闲是渲染层语义选择（决策项 D3），引入 cancelled 状态反而要动 8 语言 i18n 与全部消费方。改为三条硬规则并落测试：
1. **终态仅由 host 收尾发布**（已是结构事实，补注释+测试锁定）；
2. **engine.abort 不得在无活动回合时改状态**（Q3 修复）；
3. **finishRun 幂等**（Q9 一行守卫）。
超时/取消/完成的竞争规则已由「单 Promise settle + 单 finally + commitTurn 幂等 + intercept 吞原生终态」保证（§四-F），cron 路径的 timed_out→abort→aborted 落盘链实测自洽，直接作为 L2 的模板复用。

### 7.4 如何处理 Sub-agent——不引入父子生命周期框架，沿用现有语义 + 两个补丁

- **保持**「spawn_agent 后台跨回合存活」的产品语义（1:1 Codex，R9/R10 契约明确）。
- **Q6 由 L1 自动解决大半**：子代理共用 provider，流停滞自愈后「永久占槽」消失。可选再补 role 级 `maxTimeoutMs`（复用 `clampTimeoutMs`），非必须。
- **Q5 级联按 D2 决策**：即便不级联，也应给用户可见性——后台子代理在 UI 有活动徽标（R10 已有），补一条「父回合已终止，N 个后台子代理仍在运行」的状态提示（Batch 3 可选）。
- **槽位**：completed 占槽至 close 是 Codex 有意语义，保持；abort/error 已自动 close（`agentTool.ts:102-105`），无泄漏。

---

## 八、测试矩阵

> 原则：验证**真实取消/超时行为**（信号真实传导、进程真实终止、槽位真实释放），而非「等 timeout 后断言 UI 显示失败」。Mock LLM 注入停滞复用 e2e/mock-llm-server 已有的 hang 模式（`e2e/mock-llm-server.ts:193-197`）。现有负向测试已覆盖：中断流不产生悬挂 tool_use、审批挂起 abort、级联取消兄弟工具、重复块去重（`tests/streamingNegative.test.ts:51-298`、`agentEngineNegative.test.ts:77`）——**未覆盖**停滞自愈、迟到 abort、子代理孤儿，即下表新增项。

| # | 验收项 | 层级 | 入口 | 模拟方式 | 关键断言 |
|---|---|---|---|---|---|
| U1 | LLM 永不返回→回合限时收敛 | 单元（bun） | provider chatStream 测试 | 手工控制 ReadableStream：发 1 chunk 后永不结束；注入小 idle 阈值 | chatStream 在阈值+ε 内 reject（AiTimeoutError 语义）；错误前已回调的 onChunk 内容可从结果取回 |
| U2 | keepalive 假活→L1 不误杀 | 单元 | 同上 | 每 10ms 发注释行超过 idle 阈值 | idle watchdog **不**触发（keepalive 算活动）；文档化该边界由 L2 兜底 |
| U3 | 流停滞→已流文本保留 | 单元 | query 级（停滞 provider 注入） | 停滞流 + abort | reason=aborted；messages 含 `{content: 已流文本}`；无悬挂 tool_use |
| U4 | 迟到 abort 不翻转终态 | 单元 | AgentEngine 测试 | run 完成后调 abort() | status 保持 completed；不多发 status_change |
| U5 | discard 语义 | 单元 | streamingExecution 测试扩展 | 非信号工具执行中 discard | 副作用完成；结果为取消合成（或宽限窗后真实结果） |
| U6 | finishRun 幂等 | 单元 | cronRuns 测试 | 对已终态 run 二次 finishRun | 状态不被覆盖 |
| I1 | 停滞→自愈→槽位释放→可继续对话 | 集成（bun，host 级） | host submitOnce + 停滞 customProvider（复用 smoke 注入模式 `entry.ts:427-435`） | hang provider + 小阈值 | 回合在阈值内 error 终态；`turns` 槽删除；**立即提交第二条消息成功**；JSONL 中 partial 内容已落盘 |
| I2 | cron 超时竞争 | 集成 | submitCronRun | 完成与超时同 tick（timer 0ms + 立即 resolve） | run 恰一个终态；无重复 finishRun |
| I3 | 父终止→子代理（按 D2 决策） | 集成 | SubagentManager | spawn 后 interrupt 父回合 | 方案 A：子代理 interrupted、槽位释放 / 方案 B：子代理仍 running 且徽标可见 |
| E1 | UI 假死→超时错误→可继续 | E2E（Playwright+Mock LLM） | `e2e/` 新场景 | mock-llm-server hang 路由 | 停止按钮/错误提示出现；partial 文本在对话流中；新消息发送成功 |
| E2 | 运行中取消→进程树终止 | E2E | 复用 process 场景 grandchild 模式（`entry.ts:431`） | Bash sleep + 点停止 | 断言 grandchild pid 消失（tasklist 校验），非仅 UI 恢复 |
| E3 | 取消后发起新任务 | E2E | 既有 4 场景扩展 | 工具执行中取消 | 立即新消息正常完成（回合槽已释放） |

层级分工：U1-U6 锁机制；I1-I3 锁 host 编排与资源释放；E1-E3 锁真实用户体验（真实 Electron + 真实子进程）。全部测试为**新增**，不改不删既有用例。

---

## 九、分批实施计划

### Batch 1：最小核心超时与取消闭环（P0 止血）
| 项 | 内容 |
|---|---|
| 范围 | 新增 `src/main/agent/utils/streamWatchdog.ts`（或提取共享 ai-provider watchdog）；4 个 provider 读循环接线；`AgentEngine.abort()` 守卫（Q3） |
| 预计改动 | ~120 行业务码 + ~200 行测试；`providerHttp.ts` 不动（重试层语义不变） |
| 前置依赖 | 无 |
| 回归风险 | 低：空闲阈值内正常长思考被误杀是主要风险 → 默认取实战校准过的 180s + env 覆盖；watchdog abort 走既有 streamError 路径，但需**先做 Q4 对齐或同批带上**最小保留（否则超时错误丢 partial，见 Batch 2 第 3 条——建议 Q4 的最小版并入本批） |
| 验收 | U1/U2/U3/U4 + I1 绿；手动验收：真实 provider 断网模拟停滞（可选） |
| 人工 UI 验收 | 需要（一次性）：假死场景实测停止按钮与新消息可用性 |

### Batch 2：工具执行与 Sub-agent 生命周期
| 项 | 内容 |
|---|---|
| 范围 | L2 交互回合墙钟（`submitOnce` 可选 timeoutMs + 复用 `raceTurnOutcome`，默认策略按 D1）；Q4 完整对齐（streamError 保留 partial+工具对）；Q5 级联（按 D2）；Q9 finishRun 幂等；Q7 补偿文案升级 |
| 前置依赖 | Batch 1（idle 阈值先稳定，L2 默认值才有依据） |
| 回归风险 | 中：L2 误杀长任务（默认宽松+可配缓解）；级联改变后台子代理语义（需 D2 先行）；Q4 改变 error 路径消息结构（消费方 checkpoint/UI 需回归） |
| 验收 | I2/I3/U5/U6 + 既有 cron 套件全绿 |
| 人工 UI 验收 | 级联若实施需验收子代理面板状态 |

### Batch 3：边界竞争、日志与测试补强
| 项 | 内容 |
|---|---|
| 范围 | E1-E3 三个 E2E 场景；Q12 日志（SSE 解析 catch 补 warn、watchdog 触发事件）；Q11 abortAgent 清理（已于 batch J2N 完成）；可选：Q7 宽限窗、Q8 store 看门狗、后台子代理「父已终止」提示 |
| 前置依赖 | Batch 1/2 合入 |
| 回归风险 | 低（观测性与测试为主） |
| 验收 | E2E 三场景绿；门禁保持既定基线（主门禁存量 13 红与本轮无关，见上轮审计 P0-4） |
| 人工 UI 验收 | E1/E2 建议人工复核一次 |

不做的事（明确出界）：不重构引擎、不引入通用工具超时层、不新增状态枚举、不改 IPC 超时语义、不动 `src/server` 老树（其分叉引擎的同样问题随老树去留决策一并处理）。

---

## 十、待验证问题与需要产品决策的事项

### 待验证（不阻塞方案，实施时以测试定案）
| # | 事项 | 当前证据 |
|---|---|---|
| V1 | Electron 34.5.8 UtilityProcess 内嵌 Node 的 undici `bodyTimeout/headersTimeout` 精确行为（真死流是否 ~300s 兜底后抛错） | 【实验已证实】本机 Node v24 ≥30s 悬挂；【推断】undici 文档默认 300s；Electron 同族待实测 |
| V2 | 各真实 provider 网关的 keepalive/心跳字节模式（决定 L1 idle 阈值校准） | 未实测生产端点 |
| V3 | Q8 fs 挂死窗口的实际可行性 | 纯理论推演 |
| V4 | `src/server` 老树分叉引擎是否同样缺超时（随老树决策） | 本轮未审计老树 |

### 产品决策
| # | 决策 | 选项与建议 |
|---|---|---|
| D1 | 交互回合是否设墙钟默认值 | A. 默认不限时（仅 cron 可配，现状语义延伸） B. 默认宽松上限（如 30min）+ 设置可调。**建议 B**：keepalive 假活流 L1 防不住（实验已证实），总预算是唯一兜底；30min 远超正常交互回合，误杀面小 |
| D2 | 父回合终止时是否级联取消后台子代理 | A. 保持现状（跨回合后台语义）+ 仅超时路径级联 B. 全部级联 C. 现状+可见性提示。**建议 A**：尊重 Codex 契约，超时是失控信号应级联，手动取消是用户意图可能想保留后台 |
| D3 | 取消是否需要独立 UI 状态（区别于 idle） | 现状取消显示 idle。**建议 P3 暂缓**：转录与 run 层已可区分，UI 成本（8 语言+i18n+全部消费方）大于收益 |
| D4 | L1 idle 阈值默认值 | 180s（与 ai-provider 实战值一致，注释记载 60s 曾误杀长思考代）/ 300s（更保守）。**建议 180s + env 覆盖** |

---

## 附：本轮正面结论（防止误读）

1. **取消能力是真实的**：abort 信号真实传导到 fetch 中断（AbortError 不重试）与 Bash 进程树杀灭（taskkill /T /F），UI 显示与底层停止一致，不存在「仅 UI 取消」。
2. **资源释放是完整的**：回合槽/审批表/写禁令/文档冲突锁在单 finally 释放，覆盖 completed/aborted/error 全部路径。
3. **状态收敛结构是健全的**：单 Promise settle、commitTurn 幂等、beginTurn 未终态检查、intercept 单点终态发布、host 崩溃兜底 + journal 恢复，竞争面总体安全。
4. 缺口集中在**「超时」这一个维度**（墙钟与流看门狗）及其**二阶后果**（迟到 abort、error 路径内容保留、子代理孤儿）——这正是上一轮优先级审计 P0-1 的精确展开，本轮给出了可直接实施的分层方案。
