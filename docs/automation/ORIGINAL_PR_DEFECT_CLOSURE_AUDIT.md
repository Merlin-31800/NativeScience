# 原始 PR 缺陷关闭审计（只读，2026-11-06）

- 基线：分支 `feat/artifact-market`，HEAD `de84882`，staged=0，porcelain -uall=204（冻结轮实测）。
- 方法：以当前源码为准逐项取调用链证据；历史结论（防御档案 AUTO-001~008、Batch A/B 报告、A7 报告）仅作对照，不作判据。
- 对照表：原始 PR 审计 2×P1 + 2×P2 + P3 六小项；与防御档案编号映射：P1-1=AUTO-001、P1-2=AUTO-002、P2-1=AUTO-003、P2-2=AUTO-004、P3⑥=AUTO-005、P3②=AUTO-006、P3③④=AUTO-007、P3⑤=AUTO-008（误报）。

## 一、已完成事项源码定位确认（不重复审计）

| 事项 | 当前源码定位 | 状态 |
|---|---|---|
| AUTO-001 一次性/有限次 | cronTools.ts:18-60（CronEntry maxRuns/runCount）、:414-426（revertSkippedFire）、:401-410（accountScheduledFire）；nlTaskParse.ts:8,37,185-188（once+date+机械守卫） | **已冻结**（Batch B，CONDITIONAL PASS；详见 NEXT_ROUND_CHANGELOG 冻结节） |
| 邮件字段恢复（P1-2） | `tests/mailer.test.ts` 重写版随工作区生效，mailMarkdown 套件绿；正文=任务+执行结果（2026-11-02 用户反馈的有意瘦身，见 PR-DEFECTS/batch-a-report.md） | **已完成**（Batch A） |
| 同分钟饿死 | entry.ts:121-127：回调只 `await submitCronRun`（受理=startRun+submit），run 终态经 `void done.then` 异步收割；checkAndFire（cronTools.ts:429-447）await 仅覆盖受理+记账 | **已解决**（Batch 1 B1；锚=cronTriggerB2 A1/T2） |
| bypass 会话操纵自动化 | PermissionEngine.ts:344（`sessionCronContext && CRON_REGISTRY_LIFECYCLE_TOOLS` → deny，压过 bypass）；AgentEngine setSessionCronContext 透传；entry.ts 按 `cron-` 会话前缀装配 | **已解决**（A7；锚=automationReadonlyGate 闸门矩阵+cronGateAgentEngine.integration+cron-gate.e2e） |
| `*/70` 步长越界 | cronTools.ts:371 `new Cron(schedule.trim())` 语义校验——croner 11 拒绝 `*/70`（AUTO-008 实测复现段 A） | **原问题不成立**（审核误报） |

## 二、五项重点审计

### ① DEFAULT_CRON_OUTPUT_DIR 硬编码 —— 仍存在

- **源码**：cronTools.ts:99 `export const DEFAULT_CRON_OUTPUT_DIR = 'D:\\nexus-audit\\tasks'`；唯一消费点 cronTools.ts:125（buildCronExecutionDirective：未配置 outputDir 且提示词有写意图时作保存目录注入）。
- **配置入口**：无——全仓 grep 无设置项/配置 schema/SettingsModal 接线；该常量为模块级硬编码。
- **调用链**：submitCronRun → buildCronExecutionDirective → 注入「请将产出保存到 D:\nexus-audit\tasks」→ Agent 按指令写盘。
- **测试**：cronWritePolicy.test.ts:41/47 断言该目录在指令中的出现与不出现——锚定的是「硬编码值被注入」这一现状，非可配置性。
- **与原缺陷对照**：一致（硬编码进共享代码，换机器即失效且语义含糊）。
- **实际行为**：任何未配 outputDir、提示词含「生成报告/保存」类意图的任务，产出目录被指到开发机的 `D:\nexus-audit\tasks`；非该机的用户任务产出会写入一个意外路径（目录不存在时由 Agent 创建——等于在用户盘根创建目录）。
- **结论：仍存在（P3，产品化缺陷）**。
- **最小修复建议**：默认值改为相对工作区的 `outputs`（或读 provider/agent-config 的可选 `cronDefaultOutputDir` 字段，缺省回落相对路径）；SettingsModal 高级设置暴露该项。**验收标准**：a) 无配置时新任务指令中的目录随工作区解析；b) 配置后指令含配置值；c) cronWritePolicy 测试更新后全绿。

### ② requiresApproval × PermissionEngine × bypass 审批契约 —— 原问题不成立（经 A7 关闭）+ 一处半残余如实登记

- **源码与调用链**（当前真实三层）：
  1. `src/agent/core/query.ts:445-465`：tool 级 `checkPermissions`（非 `requiresApproval`）产生 `requiresApprovalFromTool`；:529-531 回填「tool-ask 强制 HITL」。
  2. :508-522：PermissionEngine 存在时（AgentEngine 恒有）`requiresApproval = evalRes.requiresApproval`——**CronCreate 的 `requiresApproval: () => true`（cronTools.ts:509）只在无引擎的回落分支（:523-524）被读取**，引擎路径确实是死参数；真实审批决策在 PermissionEngine。
  3. PermissionEngine：ask 档 codex 矩阵对 CronCreate 返回 `requiresApproval:true` → 真审批卡（Batch B E2E 实证：审批卡展示全量参数 `"delayMinutes": 1`，用户批准后才执行）；bypass 档 → 全放行、无卡；**:344 A7 闸门**——`sessionCronContext`（无人值守 cron- 会话）+ 生命周期工具 → **deny 压过 bypass**。
- **测试**：automationReadonlyGate「cron 会话闸门」8 例 + cronGateAgentEngine.integration（真实 query 循环）+ e2e/cron-gate.e2e.spec.ts（真实窗口攻击全拒）——**真实入口覆盖 ✓**。
- **与原缺陷对照**：原始主张「allow+auto 任务可无人值守 CronCreate/Delete 包括删掉其他自动化」→ 已被 A7 关闭（无人值守一律 deny）；「requiresApproval 死代码」表述被防御档案修正为「死参数（引擎路径不读）但审批语义由 PermissionEngine 承接，非审批缺失」。
- **残余（如实登记，非缺陷）**：**交互 bypass 会话** CronCreate 仍无审批直接执行——与 bypass=`never` 审批策略的 ZCode 语义一致，A7 审查已明示「交互 bypass 放行=有意保留」。gap 文档「CronCreate 需审批」的准确表述应为「ask 档需审批」。
- **结论：已解决（A7）；残余为有意产品行为**。

### ③ CronUpdate 改 schedule 不同步 title —— 仍存在

- **源码**：cronTools.ts cronUpdateTool execute（`if (title !== undefined) entry.title = title.trim()`）——title 仅显式传入才改，schedule 变更无任何 title 联动。
- **测试**：automationDefenseRegression T7 `[目标·门控 CAP_TITLE_SYNC]` 显式 skip（探测 `CAP_TITLE_SYNC=false`），无生效锚。
- **与原缺陷对照**：一致（AUTO-007；防御档案标注「产品决策项」）。
- **实际行为**：用户对话中「把任务改成每周五 10 点」→ schedule 变更而标题仍为旧节奏描述（如「每日简报」），列表/卡片/邮件标题全部失真。
- **结论：仍存在（P3，产品语义）**。
- **最小修复建议**：CronUpdate 在「title 未显式传入且 schedule 变更」时，按新 schedule 用 describeCronRule 同款人话规则重写 title 的节奏前缀（或至少在工具描述中强制模型同传 title）。**验收标准**：CAP_TITLE_SYNC 置 true + T7 目标测试激活转绿。

### ④ title 缺省 `prompt.slice(0, 30)` —— 仍存在

- **源码**（三处独立回退）：cronTools.ts:557（CronCreate：`title?.trim() || prompt.slice(0, 30)`）、ScheduledTasksView.tsx:1024（表单：`slice(0, 24)`）、scheduledTasksStore.ts:159（mapRemoteTask：`slice(0, 30)`）。
- **测试**：无任何断言锚定该行为。
- **与原缺陷对照**：一致（ZCode 契约要求标题保留用户节奏原话；截断后「每天 9 点给我…」可能只剩半句且丢频率词）。
- **实际行为**：NL/对话创建未给 title 时，标题=指令前 30 字符——节奏语义（每天/每周/一次性）恰在句首尚可保留，但长指令尾部语义丢失；三处截断长度不一致（30/24/30）。
- **结论：仍存在（P3，与 ③ 同族=AUTO-007 标题语义）**。
- **最小修复建议**：与 ③ 合并处理——统一 title 生成规则（一处共享函数），NL 提示词已要求「≤30 字标题」，模型多数情况会给 title，截断只兜底；低优先。

### ⑤ outputDir 写入边界（allow 档） —— 仍存在（已披露取舍）

- **源码与调用链**：submitCronRun（entry.ts:56-60）→ buildCronExecutionDirective（cronTools.ts:115-131）：allow 任务 `restrictFileWrites=false` + 指令文本「不要写入其他目录，也不要通过命令行重定向写文件」（:128）——纯提示词约束；`allowCronRoot(absOutputDir)`（SandboxGuard.ts:39）只做输出目录的沙箱放行（供写入），**不限制其他路径**。allow 任务执行档=bypass+`danger-full-access`（AgentEngine.ts:207-208）→ 文件系统无边界。
- **测试**：cronWritePolicy.test.ts 锚定指令与 restrictFileWrites 决策、deny 压过 bypass；allow 档「实际可写范围」无断言（回归计划 T5 gap 早已登记）。
- **与原缺陷对照**：一致（AUTO-005；防御档案标注「已披露取舍」）。
- **实际行为**：readonly 任务已被只读硬门 fail-closed 拦截（含 Bash 间接写，比原审计时点更强）；但 **allow 任务**的「只写 outputDir」完全依赖模型服从指令——模型偏差或提示注入可写工作区外任意路径。
- **结论：仍存在（P3，安全相关取舍）**。
- **最小修复建议**：allow+无人值守任务把 sandboxMode 从 `danger-full-access` 收窄为 `workspace-write`+allowCronRoot(outputDir) 白名单（工作区+产出目录），Bash 写重定向进 readonlyGate 同款分析；**验收标准**：allow 任务写工作区/outputDir 外路径被真实 deny（引擎级集成测试断言，非指令文本）。

## 三、完整关闭矩阵

| # | 原始问题 | 原级别 | 防御编号 | 结论 | 证据锚 |
|---|---|---|---|---|---|
| 1 | 一次性/有限次语义缺失 | P1 | AUTO-001 | **已解决**（Batch B 冻结：once 进 NL/maxRuns+delayMinutes/受理计数自动停用/表单审批卡可见） | cronTools.ts:18-60,401-426；nlTaskParse.ts:8,37,185；CHANGELOG 冻结节 |
| 2 | PR head 2 个 mailer 测试失败 | P1 | AUTO-002 | **已解决**（Batch A：测试重写同变更集生效，门禁绿；正文瘦身=有意产品决策） | tests/mailer.test.ts 现版；PR-DEFECTS/batch-a-report.md |
| 3 | 同分钟任务互相饿死 | P2 | AUTO-003 | **已解决**（触发链只等受理，收割异步化；挂死传染另由 timeoutMs 兜底） | entry.ts:121-127；cronTriggerB2 A1/T2 |
| 4 | bypass 会话无审批操纵自动化 | P2 | AUTO-004 | **已解决**（A7 闸门 deny 压过 bypass；交互 bypass 放行=有意保留并如实登记） | PermissionEngine.ts:344；cron-gate.e2e |
| 5 | ① 产出目录硬编码 | P3 | —（未入册） | **已解决（2026-11-06 P3 收尾批）**：默认目录改工作区相对 `outputs`，新任务落 `<工作区>/outputs`；显式配 outputDir 的任务不变 | cronTools.ts DEFAULT_CRON_OUTPUT_DIR |
| 6 | ② requiresApproval 死代码/审批不符 | P3 | AUTO-006 | **原问题不成立（已修正定性）**：审批语义由 PermissionEngine 承接（ask 真卡/bypass 全放行/无人值守 deny）；`requiresApproval` 属性仅无引擎回落分支读取=死参数，可清理但非审批缺口 | query.ts:506-533；PermissionEngine.ts:344 |
| 7 | ③ CronUpdate 不同步 title | P3 | AUTO-007 | **已解决（2026-11-06 P3 收尾批，用户拍板=自动重写）**：改 schedule 且未显式传 title → 标题重写为新节奏人话描述（cadenceLabel） | cronUpdateTool execute |
| 8 | ④ title 缺省 slice(0,30) | P3 | AUTO-007 族 | **已解决（2026-11-06 P3 收尾批）**：三处回退统一为「节奏描述：指令片段」（cadenceLabel/describeCronRule 同规则） | CronCreate title 缺省 + 渲染层两处 |
| 9 | ⑤ `*/70` 步长越界静默通过 | P3 | AUTO-008 | **原问题不成立（误报）**：croner 11 语义校验拒绝 `*/70`/`5/70`；仅 `*/60` 恰为上限容忍=等效整点（良性） | cronTools.ts:371；复现段 A |
| 10 | ⑥ outputDir 外写入仅指令约束 | P3 | AUTO-005 | **仍存在（已披露取舍）**：readonly 档已 fail-closed；allow 档仍全放行 | entry.ts:56-60；cronTools.ts:115-131 |

## 四、四问回答

**1. 最初 PR 的问题还有哪些真正未解决？**
四项，全部 P3 档：①产出目录硬编码（cronTools.ts:99）；③CronUpdate 改 schedule 不同步 title；④title 缺省三处 `slice` 回退；⑥allow 档 outputDir 外写入仅指令约束。两个 P1、两个 P2 全部已解决。

**2. 哪些只是历史报告遗留，当前源码已不存在？**
两条「原问题不成立」：⑤`*/70` 步长越界（croner 语义校验一直会拒，审核时未实测）；②「requiresApproval 死代码导致交互 bypass 也不审批与文档不符」——审批语义实际由 PermissionEngine 承接，原表述把「死参数」误读为「审批缺失」；无人值守路径另有 A7 闸门兜底。

**3. 哪些问题具有实际安全或产品影响？**
- **安全影响**：⑥allow 档文件写入无真实边界（bypass=danger-full-access，「只写 outputDir」纯靠指令服从；模型偏差/提示注入可写任意路径）——四项中唯一带安全属性的，且 readonly 档已 fail-closed、影响面=显式开了「允许修改」的无人值守任务。
- **产品影响**：③④标题语义失真（改节奏后标题/邮件/卡片全部沿用旧描述，误导用户）；①换机部署时产出目录落到意外路径并在盘上创建目录。①③④属体验与可信度问题，无数据破坏路径。

**4. 只允许再修复一个，最应该修复哪个？**
**⑥（allow 档写入边界）**。理由：它是唯一可能由非用户意图触发越权写入的项（安全属性）；修复面收敛（allow+无人值守档的 sandboxMode 收窄 + 引擎级断言），与已落地的 readonlyGate/A7 属同一防御体系延续，不动调度语义；其余三项（①③④）是确定性的体验缺陷，可随时低成本补齐，且 ③④ 与 AUTO-007 的产品拍板耦合（title 该如何生成需先拍板），不宜在本轮抢跑。验收标准已列于上文⑤节。

---
*审计人：本轮会话（只读，未修改任何源码/测试；本文件为唯一产出）。*
