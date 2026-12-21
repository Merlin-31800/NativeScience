# AUTOMATION_ARCHITECTURE_AUDIT — Nexus 定时任务模块本地架构审计

> 日期：2026-11-01 · 分支：feat/automation-upgrade（审计基于 main@bd2a5be）
> 方法：全部结论追踪到真实调用链（文件+函数），未依赖文件名或文档描述。

## 一、进程拓扑（事实基础）

| 进程 | 入口 | 职责 |
|---|---|---|
| Electron main | `src/main/index.ts` | 窗口/托盘/IPC 注册/配置持久化/fork Agent Host |
| **Agent Host**（UtilityProcess） | `src/main/host/entry.ts`（产物 `out/main/agent-host.js`） | **真正的 Agent 运行时**：引擎、会话持久化（JSONL）、SQLite 索引、cron 定时器、子代理、MCP |
| Bun gateway（可选独立进程） | `src/server/index.ts` | headless 运行时 + WS/REST，与桌面端存储互不相通 |

fork 关系：`AgentHostClient.start()`（`src/main/host/AgentHostClient.ts`）`utilityProcess.fork`，崩溃自动重启 ≤3 次。

## 二、定时任务模块现状（升级前）

### 2.1 数据层
- **任务存储**：`<workspace>/.nexus/crons.json`（`src/main/agent/tools/cronTools.ts` 的 `loadCrons/saveCrons`）。字段 `CronEntry`：`id/title/prompt/schedule/createdAt/lastFiredAt/paused/category`。
- **无执行历史表**：仅有单个 `lastFiredAt` 时间戳。
- **SQLite 只有会话索引**（`src/main/session/SQLiteIndexService.ts`）：`sessions/messages/message_fts`，注释明言 "Rebuildable projection only... no runtime settings or jobs live here"。
- 渲染层 localStorage 镜像 `nexus_scheduled_tasks` 含硬编码演示种子任务「生产级 AI Agent 技术周报」（`scheduledTasksStore.ts` DEFAULT_SEEDED_TASKS）——`crons.json` 里不存在，**永远不会执行的假功能**。

### 2.2 CRUD 与调度（升级前的真实链路）
- 桌面 IPC：`cron:list / cron:save / cron:delete / cron:runNow`（`src/main/index.ts`）。
- Agent 工具四件套：`CronCreate/CronList/CronDelete/CronUpdate`（cronTools.ts，CronCreate 需审批）。
- **调度器真实存在**：host 进程内 `registerCronRunner` → `setInterval(60s)` → `checkAndFire`（自研 5 字段 cron 匹配 `cronMatchesNow`，55 秒去重）。
- 到期动作：`entry.ts` 回调 `submit({ sessionId: 'cron-scheduled', ... })` → **真实调用 AgentEngine 完整执行**（全工具面、JSONL 持久化、崩溃恢复）。

### 2.3 升级前的断点（本次修复目标）
1. **执行静默**：无 run 记录、无历史 UI、无系统通知；事件总线上无 `cron-scheduled` 订阅者，结果用户不可见（只能去会话列表翻 prompt 前 60 字符命名的会话）。
2. **共享单会话**：所有任务共用 `cron-scheduled`，上下文互相污染；忙时 `submit` 抛 409，该次触发静默丢失。
3. **失败无痕**：先写 `lastFiredAt` 再执行，失败也标记已触发；无重试、无失败计数、无自动禁用。
4. **无人值守权限缺失**：ask 模式下 cron 回合审批永久挂起（无人批准），并卡死该任务后续所有触发；bypass 只有全局开关，粒度太粗。
5. **两套 cron 逻辑**：host 自研 matcher vs 渲染层 `cronHelper.ts` 逐分钟暴力扫描 1 年，行为漂移、无 DST/时区。
6. **workspace 错位**：调度器用 host 启动时固定的 `workspaceRoot`，UI 读写用实时 `currentWorkspace`——切换工作区后各看一份 crons.json。
7. **假 UI**：种子任务、立即运行的 1 秒假转圈。
8. `token_usage` 事件有类型无实现（`src/shared/types.ts`）。

## 三、Agent Runtime 能力盘点（决定升级边界）

| 能力 | 状态 | 证据 |
|---|---|---|
| 脱离聊天窗口执行 | **已具备**：`turn.submit` RPC 是 UI 无关入口 | `src/shared/agentHostProtocol.ts`；entry.ts `submitOnce` |
| 后台会话/独立 State | 已具备：per-session JSONL + 引擎懒创建 | `sessionStore.ts`；entry.ts `engines` Map |
| 工具调用 | 已具备：文件/Bash/Web/子代理/MCP/Word 等 | `src/main/agent/index.ts createDefaultAgentEngine` |
| 权限 | PermissionEngine 五级规则 + ask/bypass/plan；子代理无审批者时 fail-closed 自动拒绝 | `PermissionEngine.ts`；`SubagentEngine.ts` |
| 超时/中断 | turn 无墙钟超时（maxSteps 25 兜底）；Bash 120s/上限 600s；abort 全链贯通 | `AgentEngine.ts`、`commandTool.ts` |
| 输出持久化 | 已具备：JSONL 权威 + SQLite 投影 | `sessionStore.ts` |
| 调度器 | 自研 setInterval（本次保留并加固） | cronTools.ts |
| Job Queue/Worker | 无（不需要：桌面单机 + 串行 turn 已够） | package.json 无相关依赖 |
| 通知 | 无系统通知（本次补 Electron Notification） | main 零 Notification 调用（升级前） |
| 成本统计 | token_usage 类型存在、无 emit（本次未实现，见 UPGRADE_PLAN 暂不实施） | shared/types.ts |

**结论**：调度与执行真实，「最后一步」（记录、反馈、隔离、权限语义）缺失——属于半成品，不是 UI 壳。这也决定了升级策略：**只补断点，不重建**。

## 四、重启恢复（升级前已真实存在，本次保持）
- crons.json 持久于 workspace；host 每次启动重新 `registerCronRunner`；`lastFiredAt` 防同分钟重复。
- 进行中 turn 重启后被封条为 interrupted（`sessionStore.ts` `recoverInterruptedTurns`），cron 条目随 init 重新挂表；停机期间错过的时点不补跑（catch-up 列入暂不实施）。

---

# v2 复审：升级后架构审计（2026-11-02 @ feat/automation-upgrade 5e8849c）

> 本节取代上文「升级前」结论作为当前架构现状；v1 保留作为升级前基线与断点清单。行号为 5e8849c 下真实行号，后续改动以函数名锚定。
> 证据分级：**已验证**=读源码确认；**技术推断**=由架构推导（均注明）。v1 断点 1-8 的修复核对见 §V。

## I. 总体架构（已验证）

Nexus 为 Electron 三进程：渲染层（React）→ 主进程 → **Agent Host（UtilityProcess，`src/main/host/entry.ts`）**。调度器与 Agent 执行都在 Host；主进程只做 IPC、通知与邮件旁路。任务与执行记录是工作区 JSON 文件（`<workspace>/.nexus/crons.json`、`runs.jsonl`），SQLite 仅做可重建的会话索引——与「JSONL 权威、SQLite 投影」原则一致（cronRuns.ts:6-9）。

```mermaid
flowchart LR
  subgraph R[渲染层]
    V[ScheduledTasksView\n列表/弹窗/历史]
    S[scheduledTasksStore]
  end
  subgraph M[主进程]
    IPC[cron:list/save/delete/runNow/runs\nindex.ts:645-680]
    N[notifyCronRun:414-444\n转发+邮件+系统通知]
    AHC[AgentHostClient\nUtilityProcess 桥]
  end
  subgraph H[Agent Host entry.ts]
    SCH[checkAndFire cronTools.ts:234\n60s tick]
    SUB[submitCronRun:45]
    ENG[AgentEngine maxSteps=25]
  end
  subgraph D[工作区/.nexus/]
    CJ[(crons.json)]
    RJ[(runs.jsonl)]
  end
  V <--> S --> IPC --> CJ
  SCH -- 现读/合并写 --> CJ
  SCH -- fire --> SUB --> ENG
  SUB -- start/finish --> RJ
  SUB -- cron-run 消息 --> AHC -- :132 --> N --> S
```

图例：实线=调用/IPC；`[( )]`=JSON 文件。

## II. 数据模型对照（已验证）

| 概念 | Nexus 现状 | 位置 | 评价 |
|---|---|---|---|
| Task | `CronEntry`（host）/`ScheduledTask`（renderer）双定义 | cronTools.ts:15-42；scheduledTasksStore.ts:4-28 | 同一实体两份类型，人工同步（2d6835e 修过一次漂移） |
| Schedule | 5 字段 cron 字符串，croner 解析，本地时区 | cronTools.ts:222-231 | 无时区语义（:12 披露） |
| Trigger | 仅 `trigger:'schedule'` 占位 | cronTools.ts:28 | 事件触发无实现，预留 |
| Scheduler | 60s `setInterval` + 每 tick 现读磁盘 | cronTools.ts:234-268 | 无内存态 ⇒ 外部改动即时生效 |
| Job | 无独立队列；到点即提交，忙时 409→skipped | entry.ts:45-71 | 无积压/补跑 |
| Worker | 无池化，host 内 turn 即 worker | entry.ts:116-117 | 单任务串行 |
| Workflow | 不存在 | — | 多步靠 Agent 自主多轮 |
| Agent Runtime | AgentEngine，每任务独立会话 `cron-<id>` | entry.ts:40；AgentEngine.ts:157 | 真实脱离聊天窗口执行 |
| Session | JSONL + SessionStore + SQLite 索引 | App.tsx:344 cron:navigate→openTab | UI 可回放 |
| State | ChatState/turns Map（进程内） | entry.ts:120-122 | host 重启后进行中 turn 兜底 error |
| Run | `CronRun` JSONL，按 cronId 裁 100 条 | cronRuns.ts:12、53-92 | 三态+running、durationMs、error≤500 字符 |

## III. 四条核心调用链（已验证，行号@5e8849c）

**A 创建**：TaskModal.handleSubmit（ScheduledTasksView.tsx:838-861）→ store.saveTask（scheduledTasksStore.ts:243-257）→ `cron:save` IPC（index.ts:649-659，索引存在则展开合并）→ saveCrons（cronTools.ts:127-129）→ 下一 tick 生效。Agent 侧 CronCreate/Update/Delete（cronTools.ts:207-316）直改同一文件；`mapRemoteTask`（store:146-164）是唯一字段白名单转换点。
**B 调度**：cronRegister（entry.ts:74-86）→ registerCronRunner（cronTools.ts:47-60，定时器唯一、60s、workspace 切换经 cron.setWorkspace 重挂 index.ts:595-596）→ 每 tick：现读 → paused/非法/55s 去重/cronMatchesNow 过滤 → 跨进程 O_EXCL 触发锁（:153-181，2d6835e）→ fire → 保存前重读合并（:249-259）→ finally 释放锁。精度=分钟级（技术推断：0-60s 延迟），无优先级。
**C 执行**：submitCronRun（entry.ts:45-72）：startRun 落 running → buildCronExecutionDirective（cronTools.ts:97-114，allowRepoWrites/outputDir/写意图三分支）→ submit(sessionId=`cron-<id>`, permissionMode??auto, model/effort, sessionTitle=任务标题) → waitTurnOutcome（entry.ts:120-123、224，终态仅 {reason,error}，**无 token usage**）→ finishRun（cronRuns.ts:53-92）→ `cron-run` 消息 → AgentHostClient.ts:132-133 → notifyCronRun（index.ts:414-444：渲染实时刷新+邮件 mailer.ts:136-161+系统通知）。
**D 异常**：409→skipped 不渲染错误（runErrors.ts:12）；failed→friendlyRunError 映射（:10-33）；连续失败≥5 自动 paused（cronRuns.ts:95-117）；无人值守审批 10 分钟超时拒绝（entry.ts:128-155）；host 重启 crons/runs 磁盘态自动续、进行中 turn 兜底 error；错过时窗不补跑（技术推断）。

## IV. 权限与安全（已验证）

auto=bypass 该回合（默认）、ask=审批+10 分钟超时拒绝（防永久挂起）；禁写策略=注入指令+`addSessionWriteDeny(CRON_WRITE_TOOLS)`（entry.ts:266），deny 在决策序最前压过 bypass（cronWritePolicy.test.ts:53-62 决定性验证），回合结束清理（:307）；**边界**：Bash 不在 deny 名单（cronTools.ts:84），重定向写靠指令层约束；`allowRepoWrites`（:40）为 PR 类任务显式口子。注入面=crons.json 手改（prompt 即指令）；cronId 已净化进锁文件名（:145-147）；密钥全在 userData，不入工作区。无自动重试 ⇒ 无无限重试风险；成本上限=maxSteps 25+单会话串行。

## V. v1 断点 1-8 修复核对（2026-11-02）

| # | v1 断点 | 现状 | 证据 |
|---|---|---|---|
| 1 | 执行静默 | **已修**：runs.jsonl+历史 UI+邮件+系统通知 | cronRuns.ts 全文；index.ts:414-444 |
| 2 | 共享单会话污染 | **已修**：每任务 `cron-<id>`；busy→skipped 可见 | entry.ts:40、65 |
| 3 | 失败无痕 | **已修**：终态+failStreak+自动暂停 | cronRuns.ts:53-117 |
| 4 | 审批永久挂起 | **已修**：10 分钟超时自动拒绝 | entry.ts:128-155 |
| 5 | 两套 cron 逻辑 | **已修**：渲染层统一 croner | cronHelper.ts:4-6、20-21 |
| 6 | workspace 错位 | **已修**：cron.setWorkspace 重挂 | index.ts:595-596 |
| 7 | 假 UI 种子任务 | **已修**：DEFAULT_SEEDED_TASKS 已删除（grep 无匹配） | scheduledTasksStore.ts |
| 8 | token_usage 无实现 | **仍未实现**（终态无 usage，entry.ts:224）→ 后续规划 | 见 UPGRADE_PLAN |
| 新 | 多实例双调度 | **已修**（v1 未发现，2026-11-01 实测暴露）：触发锁+合并保存 | cronTools.ts:153-181、249-259 |
| 新 | **skipped 计入 failStreak** | **未修（P1，本复审确认）**：409→ok:false→failStreak+1，连续 5 次误自动暂停 | entry.ts:65、78-80；cronRuns.ts:107 |
| 新 | maxSteps 无任务级覆盖 | 未实现：审查类任务超回合的根因（默认 25） | AgentEngine.ts:157、848-850 |

## VI. 结论速览

| 维度 | 评级 | 一句话 |
|---|---|---|
| 调度可靠性 | 已验证 | 60s tick+磁盘权威+跨进程锁；分钟级、无补跑 |
| Agent 独立执行 | 已验证 | 每任务独立会话真实执行 |
| 状态一致性 | 已验证，1 个已知缺陷 | skipped 误计 failStreak |
| 权限安全 | 已验证 | deny 压 bypass+审批超时+Bash 边界已披露 |
| 可观测性 | 部分 | 历史/邮件/错误映射有；token 统计无 |
| 扩展性 | 中 | Trigger 枚举预留；Job/Workflow 无 |
