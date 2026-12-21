# AUTOMATION_GITHUB_RESEARCH — 开源方案调研

> 日期：2026-11-01 · 基准：Nexus = Electron + Node + better-sqlite3 + 自研 agent runtime 的本地桌面应用
> 方法：优先官方仓库与官方文档，关注真实代码实现；所有结论附链接。

## 1. OpenClaw（定位最相似，重点对象）

- 仓库：<https://github.com/openclaw/openclaw>（MIT，TypeScript，月版本号迭代快）· 文档：<https://docs.openclaw.ai/automation/cron-jobs>
- **解决什么**：给常驻个人 AI assistant 提供内建调度器（Automations，前身 cron jobs）——持久化任务、按时唤醒 agent、投递产出。
- **核心架构**：调度器在 Gateway 常驻进程；任务/run 历史存共享 SQLite state（早期 jobs.json + runs/*.jsonl，有迁移工具）。源码 `src/cron/` 分 `service/`（调度 actor + run 队列）、`store/`、`isolated-agent/`（headless 执行）。cron 解析用 **Croner**（`src/cron/service/jobs-scheduling.ts`）。
- **触发/执行/状态**：三种 schedule kind——`every`（间隔+锚点，注释明确"重试不得成为新锚点"）、`at`（一次性）、`cron`（Croner + SHA-256 确定性抖动错峰）；timer 只盯 `min(nextRunAtMs)`；调度连续失败 3 次自动禁用。
- **失败/重试/并发**：周期任务退避梯子 30s→60s→5m→15m→60m，成功重置；连续失败自动禁用并记录原因；超时分级（agent 60min/command 10min/script 5min）；run 历史双字段——执行 `status`(ok/error/skipped) 与整体 `completionStatus` 分离（"执行成功但投递失败"可精确表达）；保留 7 天/每 job 2000 条。
- **重启对账**：有终态不重跑；无终态标记 interrupted；时间调度任务至多补跑一次。
- **UI/流程亮点**：**Job Promotion**——对话中识别重复请求→自然语言复述确认→创建即启用→立刻 force 跑一次做可见验收→失败删掉；文档论证"创建即禁用等确认"更差（禁用任务逃过守护）。
- **对 Nexus 的用法**：**抄数据模型与失败语义，不搬代码**（actor + admission control 是多人年打磨，桌面应用过重；参考读物）。

## 2. n8n（成熟生产级，抄 UI 信息架构）

- 仓库：<https://github.com/n8n-io/n8n> · Executions 文档：<https://docs.n8n.io/workflows/executions/>
- Schedule Trigger 只注册 cron 给引擎，去重键 `` `${workflowId}:${nodeId}:${scheduledTime.toISOString()}` ``（`packages/nodes-base/nodes/Schedule/ScheduleTrigger.node.ts`）。
- 重试：节点级 Retry On Fail + Error Trigger 结构化错误载荷；`retryOf` 字段显式链接重试执行与原执行（执行树，非扁平列表）。
- **UI 借鉴**：Executions 列表行含 status/mode(Manual|Production|Retry)/起止/时长；权限不足时只隐数据不隐元信息（元信息与载荷分离）；从历史执行复制数据回编辑器调试。
- **代码不可复用**（workflow 图引擎 + Vue，体量大一个量级）。

## 3. Dify（借触发类型学）

- 文档：<https://dify.ai/docs> · 仓库：<https://github.com/langgenius/dify>
- v1.10 起 Triggers 体系：Schedule / Plugin / Webhook 统一为 Start 节点变体——**"触发器是工作流入口"的抽象**，为将来 webhook/事件触发留扩展位的正确姿势。
- 调度栈 Celery + Redis + Postgres（服务器架构，与桌面应用完全冲突，不引入）。Schedule Trigger 较新且有时区/next-run bug（issue #44717），成熟度低于其工作流本体。
- Run 记录含 token 消耗字段（对 agent 应用比节点耗时更相关）。

## 4. LangGraph（概念正确，引入过重）

- 文档：<https://docs.langchain.com/oss/python/langgraph/persistence>
- checkpointer 每步对图状态快照，换来断点续跑/HITL/时间旅行；但必须采用其图 runtime——与 Nexus 自研 runtime 冲突。
- **只借思想**：在 run 边界持久化状态快照、按 runId 组织——Nexus 用 run 记录 + 会话 transcript 已覆盖 80% 价值。

## 5. Temporal（明确不引入）

- 文档：<https://docs.temporal.io/self-hosted-guide>
- 四服务集群 + 外挂数据库 + schema 版本管理；`temporal server start-dev` 仅限开发。桌面应用不面对分布式故障域，引入全是运维成本。留作心智模型：**工作流 = 事件溯源历史 + 确定性重放**——SQLite append-only run log 即低配实现。

## 6. 轻量库确认

| 库 | 现状 | 结论 |
|---|---|---|
| **croner** | 活跃维护（npm 数天内更新），零依赖、TS 内建、DST/时区、`nextRun()/nextRuns()/match()`；OpenClaw 在用 | **采用**（v11，唯一新依赖）<https://www.npmjs.com/package/croner> |
| node-cron (kelektiv) | 已复活但功能较简，DST 春令时重复触发已知问题（#509） | 备选 |
| Bree | 维护放缓 | 不推荐 |
| durably | SQLite 步进恢复，理念契合但社区小、实验性 | 跟踪 |
| 通用结论 | 无统治性 better-sqlite3 job queue；社区共识"自建：SQLite WAL + 单写者" | **自研 + croner 是正解** |

参照：<https://github.com/Hexagon/cron-comparison>（注意作者即 croner 作者，有立场）。

## 对比总结

| 项目 | 成熟度 | 对 Nexus 的用法 |
|---|---|---|
| OpenClaw | 高速演进、设计深 | **抄数据模型与失败语义**（runs 双状态、退避、自动禁用、重启对账、创建即启用） |
| n8n | 成熟生产级 | **照抄 Executions UI 信息架构** |
| Dify | 产品成熟、Trigger 新 | 借触发类型学（trigger 抽象）+ run 记录含 token 字段 |
| LangGraph | 成熟（Python 生态） | 只借步骤快照思想 |
| Temporal | 成熟但重 | 不引入 |

**当前阶段最值得借鉴的前 3 项**：
1. OpenClaw 调度数据模型与失败语义（零代码、纯设计）
2. croner + "min(nextRun) timer + 启动全量重算" 模式（直接引入）
3. n8n Executions UI 信息架构（列表 → 详情 → 重试树；元信息与载荷分离）

**一句话路线**：croner（库）+ JSONL runs（OpenClaw 语义）+ n8n 式执行记录 UI；LangGraph/Temporal 只留架构注释，不进依赖树。

## 成熟度声明
- 成熟稳定：n8n、Dify、LangGraph、Temporal、croner
- 实验性/快速演进：OpenClaw（设计值得读，月版本号、出过调度器失联 critical bug，仅作参考读物）
