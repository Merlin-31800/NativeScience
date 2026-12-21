# AUTOMATION_UPGRADE_PLAN — 实施方案与优先级（含最终决策 8 问）

> 对应需求文档《Nexus 定时任务模块 UI 优化与 Automation 能力升级》第十节。

## 一、最终决策 8 问

1. **Nexus 当前的定时任务究竟已经实现了什么？**
   端到端真实闭环：UI/Agent 工具创建任务 → `crons.json` → host 进程 60s 调度器 → 到期把 prompt 提交为真实 AgentEngine 回合（全工具、JSONL 持久化）→ 重启恢复。详见 AUDIT §2。
2. **距离完整 Automation 系统还差什么？**
   run 执行记录与历史、执行反馈（通知）、无人值守权限语义、任务间会话隔离、失败处理（记录/计数/自动禁用）、前后端 cron 语义统一。
3. **哪些能力已存在只是 UI 没展示？**
   执行产生的会话内容（`cron-scheduled` 会话，升级后为 per-task 会话）、CronUpdate 的暂停恢复、`category` 字段、Agent 侧 Cron 四件套工具。
4. **哪些功能值得补充，哪些没有必要？**
   值得：runs 历史+详情（复用会话打开）、系统通知、per-task 会话、croner、审批超时、连续失败自动暂停、真实运行反馈。没有必要（本轮）：workflow 编排、webhook/GitHub 触发、重试梯子全套、成本看板、gateway 7×24。
5. **是否存在适合直接集成的开源组件？**
   croner（唯一新依赖）。其余项目只借鉴设计，不引代码。
6. **保留「定时任务」还是升级为「自动化」？**
   升级为「自动化」。依据：升级后结构=任务定义+触发+执行记录+模板，是自动化模块形态；数据层留 `trigger` 字段占位；诚实性由"只展示已实现功能"原则保证（UI 无第二种触发类型入口）。
7. **最合理的 UI 信息架构？**
   侧栏「自动化」= 任务列表（即将执行/已暂停过滤）；主区 = 空态+模板 / 任务详情（执行设置 | 执行历史双 tab）；run 详情复用会话打开。详见 UI_DESIGN。
8. **本次最值得优先实施的功能？**
   执行历史闭环（runs 记录 + 历史 UI + 通知 + 会话隔离 + 失败处理）——它把"静默半成品"变成"可验证、可观测、可信"的自动化，是所有后续能力（重试、成本、更多触发器）的地基。

## 二、实施范围（按需求第六节规则）

### 直接实施（后端能力已在，仅补前端/接线）
- 执行历史（runs.jsonl + `cron:runs` IPC + 历史 UI）、系统通知（Electron Notification）、per-task 会话、立即运行真实反馈、删除假种子/假动画、croner 统一 cron 语义、命名升级。

### 需先设计再实施（本次含最小设计并落地，理由如下）
- **数据结构**：`CronEntry` 增 `permissionMode/trigger/disabledReason/failStreak`（optional，向后兼容 agent 工具与旧 crons.json）；runs 存 `<workspace>/.nexus/runs.jsonl`（遵循"JSONL 权威、SQLite 仅可重建投影"的既有架构注释，SQLiteIndexService 明言 no jobs live here）。
- **执行生命周期**：`submitCronRun`（host）= startRun → submit → waitTurnOutcome → finishRun → 推送 `cron-run`；不改变 turn 引擎本身。
- **无人值守权限**：per-turn `permissionMode`（auto→该回合 bypass，ask→正常审批）+ cron 会话审批 10 分钟超时自动拒绝 + 回合结束重置引擎模式（防 bypass 泄漏到交互回合）。
- **调度器加固**：接受后才算触发（保持 55s 去重语义）、忙=skipped 记录、失败计数、连续 5 次自动暂停（OpenClaw 语义的最小子集，重试梯子不做）。

### 暂不实施（原因 + 未来路径）
| 功能 | 原因 | 未来扩展 |
|---|---|---|
| Webhook/GitHub 事件触发 | 无真实需求方；收益低 | `trigger` 字段 + dispatch 按 kind 分发即可接入 |
| Workflow 编排/条件分支/任务依赖 | Agent 单回合已可多步；编排引擎引入成本 >> 收益 | 若需，参考 n8n 执行树 + OpenClaw run 队列 |
| 完整重试梯子/错峰补跑 | 桌面单机、任务量小；先上失败自动暂停 | 按 OpenClaw 30s→60m 梯子补 |
| gateway 侧 7×24 调度 | gateway 与桌面存储/配置割裂，属独立部署形态 | 统一存储后再议 |
| token 成本统计 | `token_usage` 事件无 emit，需动 provider 层；本轮不动 runtime 核心 | 在 provider 流末捕获 usage → 写入 CronRun.tokenUsage 字段（表结构已留扩展空间，UI 先不展示） |
| 停机补跑 catch-up | 桌面应用停机语义复杂（用户关机 ≠ 想补跑） | 重启对账参照 OpenClaw"至多补一次" |

## 三、安全验收对齐（需求第七节）
- 不绕过审批：ask 任务审批挂起有 10 分钟超时自动拒绝；auto 是**显式创建选择**且仅限该回合。
- 不无限重试：无自动重试 + 连续失败自动暂停。
- 超时控制：沿用 maxSteps 25 / Bash 120s；run 记录 durationMs 可观测。
- 上下文隔离：per-task 会话，任务间不再共享对话历史。
- 凭证不泄漏：run.error 只存错误 message（≤500 字符），无 provider 配置/API Key 通道。

## 四、里程碑（已全部完成）
1. ✅ 数据模型 + runs 存储（cronRuns.ts + 单元测试）
2. ✅ host 执行链（submitCronRun/审批超时/cron RPC + 真实宿主 smoke）
3. ✅ main 接线（IPC/通知/workspace）
4. ✅ renderer（croner/自动化 UI/历史/权限/i18n ×8 语言）
5. ✅ 测试（DOM 6 例新增/适配 + 单测 + smoke）
6. ✅ 五份文档

---

# v2 增补：2026-11-02 竞品对照后的优先级决策（本轮 @ feat/automation-upgrade）

> 依据：`AUTOMATION_ARCHITECTURE_AUDIT.md` v2（源码审计）+ `AUTOMATION_COMPETITIVE_ANALYSIS.md`（Codex/ZCode/Trae）+ `AUTOMATION_GAP_ANALYSIS.md`（差距证据链）。架构约束不变：复用现有 Runtime/Scheduler/权限系统，不引新基础设施，保持 crons.json/runs.jsonl 兼容。

## 决策总表

| 优先级 | 事项 | 决策 | commit/去向 |
|---|---|---|---|
| P0 | 无（本轮审计未发现安全问题/数据丢失；写入策略 deny 压 bypass 已有决定性测试） | — | — |
| P1 | busy-skip 误计 failStreak（审计 §6 确认） | **立即修复** | `a8e1ee7`，契约测试 4/4 |
| P2 | 任务卡无调度语义、历史非表格（用户布局基准=ZCode 截图） | **本次优化** | `4fc51df` |
| P3 | Windows 通知身份缺失 | **顺手修复（一行）** | `bd4fcae` |
| P2 | 任务级 maxTurns（审查类超回合根因，AgentEngine.ts:157 全局 25） | **后续规划** | 过渡=代码审查模板收敛 1 commit（已验证 35-60s 完成）；实施需 CronEntry→submission→engine→UI 四层联动 |
| P2 | token 成本统计（entry.ts:224 终态无 usage） | **后续规划** | 与 v1 决策一致：provider 层捕获 usage→CronRun.tokenUsage；先确认引擎事件管道现状 |
| P3 | 状态过滤 Tab（全部/进行中/失败）+ 未读标记 + 运行中通知条 | **后续规划**（借 ZCode/Codex 收件箱模式） | 下一批 UI；当前 runs 量小收益有限 |
| P3 | 事件触发（GitHub PR 等） | **暂不实施** | 无真实需求方；`trigger` 字段占位已留；设计约束=与时间调度互斥+可合并（Codex 模式） |
| 暂不 | 云端执行/离线降级（Trae）、沙箱白名单（Trae）、auto_review 审查 agent（Codex）、RRULE（Codex）、任务数上限（ZCode） | **暂不** | 定位冲突/成本>收益/表达力溢出，逐条理由见 COMPETITIVE_ANALYSIS §11 |

## 本轮实施项的验收标准与结果

| 项 | 验收标准 | 结果 |
|---|---|---|
| failStreak 修复 | skip 不累加不清零；真实失败 5 次仍自动暂停；全门禁绿 | ✅ tests/cronFailStreak.test.ts 4/4；vitest 125/125；冒烟 passed |
| UI 批 | 任务卡含「规则·下次·次数」；历史表格化；不破坏既有交互（错误文案/打开会话/暂停态） | ✅ 新增 DOM 断言；125/125 全过；build ✓ |
| cronHelper 范围解析 | `0 9 * * 1-5` → 工作日（编辑弹窗与徽章一致） | ✅ describeCronRule/parseCronToConfig 用例覆盖 |

## 每项评估要点（对照 6.2 要求）

- **failStreak 修复**：值得改=误暂停直接伤害调度可信度；收益=正确性；方案=isCronBusySkip 分类+接线跳过；模块=entry.ts/cronRuns.ts；不动 DB/依赖；副作用=skip 不再重置已有计数（保守方向，语义有测试钉住）；成本=~20 行+测试。
- **UI 批**：值得改=用户明令以 ZCode 截图为布局基准；方案=describeCronRule（不暴露表达式）+ grid 表格；模块=cronHelper/ScheduledTasksView/i18n×8；副作用=parseCronToConfig 范围展开改变了此前退化解（编辑弹窗受益）；成本=~250 行含测试。
- **maxTurns / token 统计**：真实价值明确但跨层（协议+引擎+UI），且均有过渡手段（模板收敛/邮件耗时摘要）；按「引入成本>当前收益」暂缓，触发条件=再出现超回合任务需求或用户提出成本看板诉求。
