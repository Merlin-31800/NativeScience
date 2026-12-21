# AUTOMATION_GAP_ANALYSIS — Nexus 与竞品能力差距分析（2026-11-02）

- 方法：先本地源码审计（`AUTOMATION_ARCHITECTURE_AUDIT.md` v2）再对照竞品（`AUTOMATION_COMPETITIVE_ANALYSIS.md`）；Nexus 每项判断给代码证据；竞品查不到的写「无法确认」。
- 状态定义：已实现 / 部分实现 / 未实现 / 无法确认（竞品侧）。
- 本轮已落地的项在矩阵后单独标注 commit。

## 5.1 能力差距矩阵

| 能力 | Nexus 当前状态（证据） | Codex | ZCode | Trae | 问题与改进建议 |
|---|---|---|---|---|---|
| 定时触发 | **已实现**：60s tick+croner，cronTools.ts:234；跨进程锁 :153 | 已实现 | 已实现 | 已实现 | 精度分钟级够用；无补跑（与 ZCode skipped 语义一致） |
| 周期性任务 | **已实现**：5 字段 cron 本地时区（cronTools.ts:222） | 已实现（+RRULE） | 已实现（+every-N） | 已实现 | every-N（ZCode intervalUnit）是低成本补充，P3 |
| 对话创建任务 | **已实现**：Agent 工具四件套（cronTools.ts:207-316，CronCreate 需审批） | 已实现 | 已实现 | 已实现 | 与三家同构，无差距 |
| 任务模板 | **已实现**：8 张预设卡（scheduledTasksStore.ts:38-115，含代码审查模板） | 分享即模板 | 4 张模板卡 | 内置模板 | 可加「从历史任务创建副本」，P3 |
| Agent 独立执行 | **已实现**：每任务独立会话 cron-<id>（entry.ts:40）真实脱离聊天窗口 | 已实现（双模式） | 已实现 | 已实现 | ZCode 的 targetTaskId 跟进型会话是唯一缺口，P3 |
| Workflow 编排 | **未实现**（无 Job/Workflow 概念，多步靠 Agent 自主） | 无法确认 | 无法确认 | 无法确认 | 三家公开资料也未展示任务级编排；维持 Agent 自主多步，不新建编排层 |
| 执行历史 | **已实现**：runs.jsonl 每任务 100 条（cronRuns.ts:12）+ 历史 Tab | 已实现（收件箱） | 已实现（表格） | 已实现 | 表格化已落地（4fc51df）；「未读标记」缺，P3 |
| 实时执行日志 | **部分实现**：可回放执行会话（App.tsx:344 cron:navigate→openTab），无 run 级日志流 | 无法确认 | 无法确认 | 无法确认 | 会话回放已覆盖诊断需求；run 级日志流等真实需求 |
| 失败重试 | **未实现**（失败即记，无自动重跑）；有连续失败自动暂停（cronRuns.ts:95-117） | 未知 | 未知 | 未知 | 三家公开文档均未见重试策略；Nexus 的自动暂停+手动重跑语义清晰，维持 |
| 任务中断 | **部分实现**：turn 无墙钟超时（maxSteps=25 兜底，AgentEngine.ts:157）；abort 全链贯通 | 未知 | 闲时任务 Esc 即终止 | 未知 | **任务级 maxTurns/maxDuration 缺失**是审查类任务超回合的根因，P2 方案见 PLAN |
| 权限审批 | **已实现**：auto=bypass/ask+10 分钟超时拒绝（entry.ts:128-155）；禁写 deny 压 bypass（entry.ts:266） | 已实现（沙箱+auto_review） | 已实现（工具分级审批） | 已实现（沙箱三模式） | 比公开竞品文档语义更细；缺沙箱/白名单，后续规划 |
| 成本统计 | **未实现**：turn 终态无 token usage（entry.ts:224） | 部分（面板有、单次明细未知） | 部分（闲时免费） | 未发现 | **唯一明确短板**，P2：引擎已有 usage 事件则透传落 CronRun |
| 事件触发 | **未实现**（trigger:'schedule' 占位，cronTools.ts:28） | 已实现（GitHub/Gmail/Slack） | 未发现 | 未发现 | 仅 Codex 有；等真实需求，设计时遵循「事件与时间互斥+合并」 |

### 本轮已落地的差距项（commit）
- 任务卡调度徽章 + 历史表格（对齐 ZCode 基准）→ `4fc51df`
- busy-skip 不计入失败（可靠性，Nexus 特有缺陷）→ `a8e1ee7`
- Windows 通知身份 → `bd4fcae`
- 多实例双调度锁 + allowRepoWrites + 弹窗限高 → `2d6835e`、`63fcfc0`

## 5.2 问题证据链（逐条）

### 问题 1：busy-skip 误计入连续失败 → 误自动暂停（P1，已修复）
```text
当前问题  */1 任务被上一次长 run 连挡 5 次（每次 skipped）会被自动暂停
源码证据  entry.ts:65（409→skipped，返回 ok:false）→ entry.ts:78-80（result.ok 传入）
          → cronRuns.ts:107（!ok → failStreak+1）→ :109-112（≥5 置 paused）
原因      done 的 {ok,error} 二值无法区分「真失败」与「良性跳过」
影响      用户任务静默停摆且带错误的「连续失败」文案；调度可靠性受损
竞品参考  ZCode：漏跑一次性任务记 skipped 不补跑（官方文档）——skip 是独立终态语义
优化方案  isCronBusySkip 分类 409；skipped 不调 recordFailureStreak
涉及模块  src/main/host/entry.ts、src/main/agent/tools/cronRuns.ts
测试证据  tests/cronFailStreak.test.ts 4/4（skip 不累加/失败仍暂停/混合语义/409 分类）commit a8e1ee7
验收结论  已修复并单元验证通过；冒烟 cronSkippedRecorded 仍通过
```

### 问题 2：任务配置与执行能力断层——maxTurns 不可配（P2，后续规划）
```text
当前问题  审查类任务 3 commit 范围耗尽默认 25 回合失败（2026-11-01 实测 turn max_turns）
源码证据  AgentEngine.ts:157（maxSteps ?? 25）；:848-850（max_turns 终态）；
          entry.ts:54 submit 不传任务级 maxSteps；CronEntry 无该字段
原因      引擎上限是全局默认，任务类型差异（巡检 vs 审查 vs PR）未被建模
影响      用户任务以「失败」告终但 prompt 本身可完成——配置层无法自救
竞品参考  Codex/ZCode/Trae 均无任务级回合上限的公开配置（无法确认级别）
优化方案  CronEntry.maxTurns（缺省 25）→ submission → engine；UI 收进「更多设置」；
          前置：模板/文档已收敛审查范围到 1 commit（2d6835e）作为过渡
涉及模块  cronTools.ts、entry.ts、AgentEngine、ScheduledTasksView、i18n
测试证据  未实施（规划项）；过渡方案已验证：代码审查模板 prompt 收敛（实测定时审查 35-60s 完成）
验收结论  暂不实施，理由：需引擎/协议/UI 三层联动，当前有 prompt 层过渡手段
```

### 问题 3：token 成本不可观测（P2，后续规划）
```text
当前问题  用户无法回答"这个任务每月烧多少 token"
源码证据  entry.ts:224 turnOutcomes 只组 {reason,error}；CronRun 类型无 usage 字段（shared/types）
原因      引擎事件管道未透传 usage 到自动化层
影响      无人值守任务的成本黑洞；三家竞品也仅有账户级统计（竞品单次明细均未知）
竞品参考  Codex usage 面板（账户级）；ZCode 闲时免费标识（任务级）
优化方案  若 AgentEngine 事件已含 usage → waitTurnOutcome 透传 → CronRun.tokenUsage →
          历史表格列+邮件摘要；若引擎无 → 先落「耗时/次数」月度聚合
涉及模块  entry.ts、shared/types.ts、cronRuns.ts、ScheduledTasksView、mailer.ts
测试证据  未实施（规划项）
验收结论  暂不实施，理由：需确认引擎事件管道现状，属跨层改造
```

### 问题 4：UI 与 ZCode 基准的剩余差距（P3，部分已落地）
```text
当前问题  任务卡无调度语义徽章、历史非表格（2026-11-02 前状态）
源码证据  旧版 ScheduledTasksView.tsx 任务卡第二行仅 nextRunStr；历史为卡片流
原因      升级优先做执行闭环，任务面 UI 沿用初版
影响      用户扫视任务列表需逐条点开才知道"何时跑/跑过没"
竞品参考  ZCode 8 张截图（行为观察）：chip 三元组+表格历史+状态过滤+通知条
优化方案  分两批：本轮落地徽章+表格（4fc51df）；状态过滤 Tab/未读标记/运行中通知条留下一批
涉及模块  ScheduledTasksView.tsx、cronHelper.ts、i18n
测试证据  vitest 125/125（含新徽章/表头断言）；cronHelper 新增 describeCronRule 用例
验收结论  第一批已落地并验证；第二批列入 UPGRADE_PLAN P3
```

### 附：同源修复（审计过程中顺带确认并修复）
- parseCronToConfig 周字段不认 `a-b` 范围（`0 9 * * 1-5` 退化为「每周一」，编辑弹窗同样受影响）→ cronHelper.ts 范围展开（4fc51df，cronHelper.domtest 覆盖）
- mapRemoteTask 丢布尔字段（编辑保存把 mailNotify/allowRepoWrites 静默改回默认）→ 透传修复（2d6835e）
