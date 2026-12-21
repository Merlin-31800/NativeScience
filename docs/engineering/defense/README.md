# Engineering Defense（工程防御机制）

> 来源：2026-11-04 对 PR #8（Automation）审核问题的系统性复盘。目标不是记录问题，而是把问题转化为后续开发可重复执行的检查动作。
> 审核基线：`feat/automation-upgrade` 本地头 c02a37a；现状基线：`feat/artifact-market` 工作区。逐案例的状态差异见案例档案总览表。

## 文档索引与阅读顺序

| 顺序 | 文档 | 用途 | 读者 |
| --- | --- | --- | --- |
| 1 | [AUTOMATION_FAILURE_CASES.md](./AUTOMATION_FAILURE_CASES.md) | 8 个案例的完整档案：链路、根因、复现、现状；含 3 处对审核结论的修正 | 复盘时全读；日常按编号查阅 |
| 2 | [DEVELOPMENT_DEFENSE_RULES.md](./DEVELOPMENT_DEFENSE_RULES.md) | 通用防御规则 U1–U20：需求语义/异步/权限/兼容/测试/PR 自检，每条含触发、动作、验收、案例追溯 | 所有开发任务开工前通读一次 |
| 3 | [AUTOMATION_DEFENSE_RULES.md](./AUTOMATION_DEFENSE_RULES.md) | Automation 专项规则 A1–A13：时间语义/调度循环/无人值守权限/通知/数据契约 | 触及自动化模块时必读 |
| 4 | [AUTOMATION_REGRESSION_TEST_PLAN.md](./AUTOMATION_REGRESSION_TEST_PLAN.md) | 已有测试覆盖图 + 缺失回归测试 T1–T9（含可落地代码骨架） | 写/改测试时对照 |
| 5 | [CODING_AGENT_PR_CHECKLIST.md](./CODING_AGENT_PR_CHECKLIST.md) | 提交前可执行检查清单（含一分钟底线版） | **每次 commit/PR 前逐项执行** |

## 适用范围

- 通用规则（U*）：全部模块。
- Automation 规则（A*）：cronTools / cronRuns / entry.ts 自动化段 / naturalLanguage / nlTaskParse / mailer / 自动化视图。
- 不要把本轮案例的具体实现方案机械推广到所有模块——推广的是检查动作，不是方案。

## 已确立的关键事实（一句话版）

1. AUTO-003/005/006/007 在当前开发线**仍然存在**；AUTO-001 已修复（2026-11-06 Batch B，工作区未提交：once 进 NL 白名单、CronEntry/CronCreate 支持 maxRuns/delayMinutes、达上限自动停用，详见案例档案修复批注与 DEFENSE_RULES A1 五层映射表）；AUTO-002 测试面已绿（工作区未提交）；AUTO-008 为审核误报；AUTO-004 已修复（2026-11-04 A7/A8，未提交）。
2. 三处审核结论修正：AUTO-003 进程内是「延迟」而非「静默丢失」（丢失需进程退出）；AUTO-006「requiresApproval 死代码」不成立（query.ts:529-531 tool-ask 回填），真实缺口是 bypass 自动批准；AUTO-008 croner 11 实际拒绝 `*/70`。
3. 两个流程缺口是多数缺陷的共同土壤：**门禁未锚定最终提交树**（AUTO-002）与**行为类结论未运行最小复现**（AUTO-003/008）。

## AUTO-005 写入边界状态（2026-11-06）

allow 档命令写入边界=**纵深防御（冻结）**：PermissionEngine 1.3 闸+边界扫描器四轮收敛，已列攻击路径全拒（45 例矩阵）；开放残余（如实登记）：F1 非配对反引号长尾、配对反引号 PS 转义变异、双引号内命令替换、wrapper 族、P3-2 写头族、tmpdir 豁免——四轮「修复→新绕过」实证静态扫描不可穷尽，**可证明边界唯运行时隔离**（容器化评估=`docs/automation/AUTO005_CONTAINERIZATION_FEASIBILITY_ASSESSMENT.md`，CONDITIONAL，前置=Docker/WSL 安装决策）。原始 PR 缺陷收口矩阵见 `docs/automation/ORIGINAL_PR_DEFECT_CLOSURE_AUDIT.md`。

## 锁协议专项状态（2026-11-06）

跨进程 Cron 锁 v2.1（`src/main/automation/lock-primitive/pidLockDir.ts`）专项已走完 Phase 0 → Phase 1A → Phase 1B（Batch 1 / Batch 2）并逐轮独立审查闭环；Phase 1B Batch 2 已**有限条件收尾**（唯一遗留：B1 SIGKILL 恢复=已知未通过、直接原因未查明，重新调查触发条件登记于 BATCH2_REPORT §12）。**专项正式转入维护状态**：不启动 Batch 3，不主动追加锁协议测试或重构；只有出现新的、可复现的生产问题，才重新开启专项调查。最终裁定与证据链：`AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_REPORT.md` §14、`AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_P21_FIX_DELTA_REVIEW.md`。

## 维护约定

- 每个新确认的缺陷：先进案例档案（含可执行复现），再提炼规则（只在与现有规则不重复时新增），最后落回归测试。
- 规则总数控制在 35 条以内；淘汰「没法执行验收」的条目。
- 回归测试 T1–T9 实现后，在测试计划中把对应行改为「已落地 + 测试文件名」。
