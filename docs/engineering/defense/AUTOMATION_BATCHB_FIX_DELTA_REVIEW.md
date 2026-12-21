# Batch B 修复后 Delta 复核报告（代存）

> 代存说明：本报告由第二名独立 Pre-PR Reviewer 子代理生成（36 工具/131.3 万 tokens），审查对象为 Batch B 修复**后**当前代码（HEAD de84882 工作区，2026-11-06）。Reviewers 无仓库写入权限，由主会话按原样代存（冻结归档轮落盘）。审查基线=首轮审查 [AUTOMATION_BATCHB_FIRST_REVIEW_CONDITIONAL_PASS.md](./AUTOMATION_BATCHB_FIRST_REVIEW_CONDITIONAL_PASS.md) 的 P2×3/P3×5。
> 结论：**PASS**——七项发现全部闭环，修复未引入 P0-P2 新缺陷；附带 2 条 P3（问题 1/2）已登记为 Batch B 遗留项。

全部核验完成。汇总输出复核报告。

## 变更概述

本轮为 Batch B（AUTO-001 一次性/有限次任务）验收后修复轮的 delta 复核。修复内容：①成功收割对停用条目 disabledReason 的抹除守卫；②编辑弹窗次数输入初始化含 1；③新增忙跳过配额回冲 `revertSkippedFire` 并接入收割回调；④NL 一次性意图机械守卫；⑤详情配额钳制、任务卡派生 schedule、changelog 计数更正。我从 diff 与调用链自行确认了以上均落在这 11 个文件内。

## 审查范围

- **基线**：调度方明确给定（HEAD de84882，全部未提交，范围以文件清单为准）——明确，无歧义。
- **风险评级：高**——触及调度受理/记账核心语义（受理计数、自动停用、注册表共享状态锁内 RMW）且翻转既有行为（成功清除 reason）。
- **加载检查域**：通用+需求（默认必跑）、并发可靠（调度器/RMW/收割窗口）、回归兼容（既有清除行为翻转、reason 三态语义、UI 暂停契约）、测试质量（断言翻转+新增测试）。**未加载安全权限**：修复轮 diff 未触及权限/审批/文件写入/网络/密钥面（回冲与守卫均为调度语义）。案例库命中 `one-time-semantics-loss.md` 已读。
- **实跑验证**：`bun test tests/cronRuns.test.ts tests/cronOnceFinite.test.ts` = 26 pass / 0 fail；`bun test tests/nlTaskParse.test.ts` = 39 pass / 0 fail；`npm run typecheck`（node+web，noEmit）= 0 错。E2E spec 未实跑（需 build+Electron，静态核验其断言链）；changelog「13 文件 169 tests」未复跑（避免全量，不采信也不证伪）。

## 问题清单

### 逐项裁定表

| 项 | 裁定 | 关键证据 |
|---|---|---|
| P2-1 | **闭环** | `D:\nexus\src\main\agent\tools\cronRuns.ts:177` 守卫改为 `if (ok && !entry.paused) delete entry.disabledReason`；对照两例 `tests\cronOnceFinite.test.ts:252-276`（停用中保留/非停用仍清除）；旧断言翻转 `tests\cronRuns.test.ts:104-114`。我沿可达状态穷举：成功收割时 paused=true 只能来自受理时完成停用（fire 锁使失败停用无法与在飞成功 run 交叠）、UI 手动暂停（reason 已被清）——保留 reason 均为正确语义，非迎合实现的弱断言 |
| P2-2 | **闭环** | `ScheduledTasksView.tsx:874` 初始化 `task?.maxRuns != null ? String(task.maxRuns) : ''`（含 1）；保存路径 `:1040`（unpinned 走 `clampMaxRuns(maxRunsInput)`='1'→1）；e2e D2 见特检 (c) |
| P2-3 | **闭环**（附 1 条 P3 残留） | `cronTools.ts:414-426` revertSkippedFire + `entry.ts:126` 接线；三态判据与窗口交互推演见特检 (b)；单元 3 例实跑通过 |
| P3-2 | **闭环** | `nlTaskParse.ts:185-188` ONCE_INTENT_RE，仅当 freq 合法且 ≠once 且原文命中一次性信号词才追加 schedule 待确认；测试 2 例（`tests\nlTaskParse.test.ts:294-304`）实跑过 |
| P3-3 | **闭环** | `ScheduledTasksView.tsx:605` `Math.min(runCount ?? 0, maxRuns)` 钳制 |
| P3-4 | **闭环** | `CronTaskCard.tsx:25` 从 `result.output` 的 `Schedule:` 行提取 5 字段；与产出格式 `cronTools.ts:585` 对账吻合 |
| P3-5 | **闭环** | `NEXT_ROUND_CHANGELOG.md:16`「22 例」与实跑 22 一致；`:43` 守卫 +2 例有记载 |

### 三项特检

**(a) cronRuns.test.ts 断言翻转质量**：不是弱断言。翻转后的断言方向（`:113` paused 条目成功收割后 reason 保留）与新语义本身一致，且反向用例（非停用条目陈旧原因仍清除，`cronOnceFinite.test.ts:265-276`）同变更集存在——旧语义的清理职责未被静默丢弃。唯一残留：测试**标题**（`cronRuns.test.ts:81`「成功归零并清除原因」）未随断言翻转更新，见下方问题 1。

**(b) revertSkippedFire 解除停用判据反例推演**：判据 `paused && runCount<maxRuns && disabledReason.includes('停用')`（`cronTools.ts:419`）。三类状态逐一推演：
- 完成停用：reason=「一次性任务已执行，**自动停用**」/「已完成 N 次执行，**自动停用**」→ 命中，解除——正确（本次 fire 零执行，配额已回冲，重新武装）。
- 失败自动暂停：reason=「连续失败 N 次，已自动暂**停**」→「停」后无「用」，`includes('停用')` 为 **false** → 不解除——正确，且有单元实跑（`cronOnceFinite.test.ts:309-321`）。
- 用户手动暂停：UI 路径 togglePause 传 `disabledReason: undefined`，经 IPC 结构化克隆保留 undefined 属性、`cron:save` spread（`src\main\index.ts:671` `{...old, ...task}`）覆盖清除注册表 reason → 无 reason 不解除——正确；CronUpdate 工具路径 `paused:true` 不清 reason，可能留陈旧「停用」reason，但该组合下要触发 revert 必须在「受理计数→skip 收割」的毫秒级窗口内完成手动暂停，且 paused 条目无法被 checkAndFire 受理（`cronTools.ts:434`），现实不可达。
- 幂等性：非幂等（重复调用会多回冲一次），但唯一调用点 `entry.ts:126` 挂在单次 settle 的 done promise 上，`done` 全 catch 永不 reject（`entry.ts:62-107`），错误分支（`:135-138`）不调 revert——当前仅执行一次，结论安全。
- 窗口交互：孤儿补记账路径（`cronTools.ts:461-470`）判据为 `startedAt-lastFiredAt>60s`，skip 路径两者同刻（差毫秒）→ 不会把 skip 误判孤儿，无重复计数；revert 在 `releaseCronFireLock` 之后（`entry.ts:124-126`），间隙内他实例重触发被 55s lastFiredAt 去重拦截；revert 与 recordFailureStreak 为同回调内同步顺序执行，无锁交错。配额无超额路径：总执行数 = 未回冲受理数 ≤ maxRuns。
- **revert 失败路径**（`updateCrons` 返回 undefined，`cronTools.ts:425`）：仅 WARN，无重试；残留=配额被吃+任务停在「一次性任务已执行」态但零执行，且该条件不会像孤儿记账那样自然持续重试——见下方问题 2。

**(c) e2e D2 真实性**：真实经过完整链路。`e2e\cron-once-finite.e2e.spec.ts:172-190`：真实聊天→审批卡→创建 unpinned 一次性任务→打开自动化视图→hover 编辑→断言 `max-runs-input` 回填 `'1'`（`:187`）→点击「保存任务」→断言弹窗关闭（`:189`）→**`readCrons()` 重新从磁盘读 crons.json 断言 maxRuns===1**（`:190`）——不是只看输入框初值。真实 Electron+真实持久化+真实 IPC；本审查环境未实跑（静态核验流程与断言完整）。

### 新发现问题（按严重度）

**问题 1：翻转后的测试标题与断言矛盾，测试文档失真**
- 严重度：P3
- 位置：`D:\nexus\tests\cronRuns.test.ts:81`（断言在 `:108-114`）
- 触发条件：任何读者按用例标题理解语义。
- 预期 vs 实际：预期标题描述当前断言（成功归零、原因保留）；实际标题仍为「成功归零并清除原因」，与 `:113` `expect(cleared.disabledReason).toContain('自动暂停')` 相反——按标题理解会得出与代码相反的语义。
- 影响：维护者误读；未来「修复」可能把断言改回旧语义（正是 P2-1 的缺陷）。
- 源码证据：`:81` `it('失败累计达阈值自动 paused + disabledReason；成功归零并清除原因', ...)` vs `:104-107` 注释已解释新语义但标题未改。
- 复现/验证：读文件即可；实跑该用例 pass（断言与实现一致，标题失真）。
- 判断依据：回归审查域「行为变更与其测试须同一变更集更新」的文档一致性面（②技术必要条件，低危）。

**问题 2：revertSkippedFire 锁忙失败无重试且无自愈路径，残留错误停用态**
- 严重度：P3（已披露的 shortcut，与既有 F-4/孤儿记账窗口同类，不阻断）
- 位置：`D:\nexus\src\main\agent\tools\cronTools.ts:425`（实现 `:414-426`，披露注释 `:412`）
- 触发条件：skip 收割瞬间注册表锁被其他进程持有（多实例同工作区受支持场景）。
- 预期 vs 实际：预期回冲落盘；实际放弃回冲仅 WARN。残留态：一次性任务配额被吃 + `paused=true`+「一次性任务已执行，自动停用」，但它从未执行；该状态无自然重试（孤儿记账因条件持续成立会下一窗口重试，`cronTools.ts:468` 的注释本身点明了这一差别；revert 的条件不持续）。既有 `recordManualFireAccounting` 有 3 次有限重试（`:176-188`）可参照。
- 影响：用户需手动恢复任务；有 WARN 可观测，概率低（锁 RMW 段毫秒级）。
- 源码证据：`:425` `if (done === undefined) console.warn(...)` 无重试循环。
- 复现/验证：静态推断+置信度中高；需多实例并发压测才能活体复现（开发方亦如实标注「活体并发未复现」）。
- 判断依据：并发审查域「静默失败/任务丢失留痕」+ 调用链事实；注释已披露为同类既有窗口，按协议不升级为缺陷。

**ONCE_INTENT_RE 误伤面核查（无缺陷，记录）**：正则本身正确（半/全角数字、可选空白、「明天/后天/大后天」「分钟|小时后」）；误伤方向均为「多一枚待确认徽章」（如「每天…明天开始」「custom+pinned」场景），注释 `nlTaskParse.ts:184` 已披露且方向安全（宁确认勿静默）。未命中形态（「半小时后」「一小时以后」「一分钟后」中文数字、英文 tomorrow）守卫不触发，回落到 LLM 解析+既有校验——属兜底守卫的已知覆盖边界，非本次修复引入的回归，不列缺陷。

### 范围外改动检查

修复轮 11 个文件的 diff（对 HEAD）内容均为 AUTO-001/Batch B 及其修复轮改动；`CronTaskCard.tsx` 全 diff 逐行核过，无无关格式化或顺带重写。工作区中其他修改文件（mailer、PermissionEngine、Sidebar 等）属其他批次，按调度方指示不在范围。`tests/.tmp/`、`e2e/` 已由 gitignore/未跟踪状态处理，无仓库污染。

## 待验证事项

1. **e2e D2 及全 spec 未在本环境实跑**（需 `npm run build` + Electron + 约 2-4 分钟真实触发窗口）：静态核验断言链真实有效（含磁盘重读注册表），但运行时行为以开发方声明的「E2E 1 passed」为待采信项——建议合并前在带 GUI 环境复跑一次 `-g cron-once-finite`。
2. **changelog 门禁数字**（`:47` 「子集 13 文件 169/167」）：未复跑该子集，不采信不证伪；其中与本 delta 直接相关的两个文件已实跑通过。
3. 问题 2 的活体复现需多实例并发注入（锁忙窗口毫秒级），静态推断置信度中高。

## 结论

**PASS**——七项发现全部闭环且关键调用链逐一核实（P2-1 守卫语义经可达状态穷举成立、P2-3 判据三态反例推演均不可现实触达、D2 真实走编辑→保存→磁盘重读），修复未引入 P0-P2 新缺陷，仅有 2 条 P3 附带（测试标题失真、已披露的锁忙残留窗口）；指定测试 26+39 实跑通过、typecheck 0 错。
