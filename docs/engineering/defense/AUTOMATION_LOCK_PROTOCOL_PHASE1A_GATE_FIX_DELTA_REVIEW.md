> 落盘说明：本文件由调度方（主会话）于 2026-11-05 原样保存自 Pre-PR Reviewer 定向审查的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。

# Phase 1A 准入前置修复（F-1/F-2/F-3/F-4/F-6）独立 Pre-PR 审查报告

- 审查人：独立 Pre-PR Reviewer（未参与实施）
- 日期：2026-11-05
- 审查对象：工作区未提交变更（基线 HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`，分支 `feat/artifact-market`）
- 对照实施报告：`docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_REPORT.md`（仅作主张清单，全部经独立核对）

## 变更概述

本轮为 Phase 1A 审查三项前置的定向修复：①`cronTools.ts:159-166` 生产 `registryLockEngine` 接入分级 console log sink（F-1）；②新增导出 helper `recordManualFireAccounting`（cronTools.ts:170-182，Atomics.wait 有界重试）并接入 `entry.ts:502-507` 的 `cron.runNow` 手动记账路径，锁忙耗尽走 `logger.warn`（F-2）；③孤儿补记账分支补 `console.error`（cronTools.ts:401，F-3）；④`cronRuns.ts:158-163` 锁忙分支补 `console.warn`、返回形状不变（F-4）；⑤全量失败清单落盘留痕（F-6）。新增 R7/R8/R9 真实多进程测试。原语模块 `pidLockDir.ts` 本轮未改（mtime 17:05:07 早于本轮文件 17:32:35，与声明一致）。

## 审查范围

- **基线**：调度方明确给定 HEAD `de84882`，工作区全部未提交改动为候选 diff。已核实无歧义。
- **风险评级：高**——触及跨进程互斥原语的调用面、手动触发记账（数据一致性）与日志可观测性接线，且为放行门禁裁决性审查。
- **执行检查域**：通用与需求（全量）、并发可靠（Atomics.wait 阻塞/重试交错/多进程锁竞争）、回归兼容（调用方契约/返回形状）、测试质量（R7/R8/R9 断言逐条核实）。安全权限未展开专项——本轮 diff 无权限面变化（A7/B2/触发锁未触碰，入口 grep 核实）。
- **执行方式**：静态逐行 + 调用链穷举（helper 全部调用方 grep、updateCrons 全部调用方沿用上轮清单复核）+ 证据文件时间戳与内容核对 + 独立复跑 typecheck（--noEmit，0 错误）。**未复跑**任何 bun/vitest/Playwright（保护证据文件与零仓库写入纪律），R1-R9 PASS 结论采信全量日志 `bun-full-p1bgate.log`（17:36:44，晚于本轮源码改动 17:32:35）中的逐条 `(pass)` 记录。

## 问题清单

无 P0/P1/P2。以下 P3 均为新发现或残留注记：

### G-1 F-2 `recorded` 返回值不严格等于「已落盘」
1. **标题**：write 回调返回 false（条目已被并发删除）时 helper 报 `recorded` 但 `saveCrons` 被跳过
2. **严重度**：P3
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:178`（`if (r !== undefined) return 'recorded'`）与 ：202（`if (result !== false) saveCrons(...)`）；write 实现 `D:\nexus\src\main\host\entry.ts:502-506`（`return Boolean(mine)`）
4. **触发条件**：手动触发受理后、记账执行前，该任务被删除。
5. **预期 vs 实际**：预期（报告 §3 口径「recorded=记账成功」）应区分「已写入」与「无可写对象」；实际=两者都返回 `recorded`。
6. **影响**：无错误状态——条目已删则 55s 锚点无对象可保护；仅语义口径不严格，不影响任何调用方决策（`busy-exhausted` 才告警）。
7. **源码证据**：如上。
8. **复现**：静态（确定性）。
9. **判断依据**：层级③（加固建议——写不出实际损害场景）。
10. **是否阻塞 Phase 1B**：不阻塞。建议区分「已写入」与「无可写对象」或在注释中收窄口径。

### G-2 实施报告 F-6 数字偏差：1336 vs 实际 1339
1. **标题**：报告称「bun 全量 1336 tests」，留痕日志实为 1339
2. **严重度**：P3
3. **位置**：`AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_REPORT.md:33`；对照 `tests/lockproto/.build/bun-full-p1bgate.log:2229`（`Ran 1339 tests across 160 files`，1309 pass / 17 fail）
4. **影响**：报告转述数字错误，证据文件本身成立；17 个唯一失败、34 行打印、零 cron/registry/lock 失败均经独立复算证实（我按日志失败行自行去重并与清单 diff，仅行尾空格差异）。
5. **判断依据**：层级②（验证证据准确性）。

### G-3 F-2 阻塞时长口径：≤300ms 仅指等待部分
1. **标题**：实际墙钟 = 2×150ms 等待 + 3 次 updateCrons 文件 I/O，严格说 >300ms
2. **严重度**：P3
3. **位置**：`cronTools.ts:176-180`；锁忙 acquire 快路径无内部 sleep（`pidLockDir.ts:591-593` holder-alive 立即返回）
4. **影响**：每次失败尝试的 I/O 为 ms 级，总阻塞约 300ms+ε，量级不变；代码注释口径（≤attempts×delayMs=450ms）与报告口径（≤300ms）均不误导，记录在案。
5. **判断依据**：层级③。

### G-4 F-2 write 回调抛错时 runNow 以错误收场但 run 已受理
1. **标题**：saveCrons 抛错（磁盘类故障）→ 异常穿透 helper → runNow 返回错误，而 run 实际已提交执行
2. **严重度**：P3
3. **位置**：`cronTools.ts:193-207`（updateCrons 传播 fn 异常、finally 释放锁）；helper 无 catch；`entry.ts:669-670` dispatch 外层捕获
4. **影响**：无静默丢失（显式错误、锁正确释放、run 照常执行、锚点缺失由下窗口兜底）；用户可见状态与实际轻微不一致，现实触发概率低（本机写失败）。属 updateCrons 既有传播语义的自然结果，非本轮引入。
5. **判断依据**：层级③。

### 残留注记（沿承上轮，非本轮缺陷）
- F-4 语义塌缩根治（`counted` 判别字段）未做：cronRuns.ts:158-163 现以 WARN 补可观测性；调用方（entry.ts:123/137，全仓仅此两处）仅消费 `autoPaused`，返回形状不变经 R9 真实多进程测试锚定。「每连失败时点恰逢锁忙才丢计数、极端情形可推迟 auto-pause」仍为真实残余风险，锁持有为 ms 级、概率低、现可经 WARN 观测——顺延 1B 接口评审的取舍成立。
- F-3 日志文案「注册表锁忙」（cronTools.ts:401）未覆盖 acquire 的罕见协议失败原因（fresh-dir/gate-fail/budget-exhausted 等）——但 `updateCrons` 返回 undefined 的全部此类原因均经 F-1 sink 以 WARN/ERROR 事件可观测，可辨识性成立，不构成误导性缺陷。

## 关键链路核实记录（对照重点审查项逐项）

**F-2 手动触发记账（P1）**：helper 全部调用方 = entry.ts:502 一处（grep 穷举，测试除外），默认参数 3 次/150ms。**Atomics.wait 执行线程**：entry.ts 经 `src/main/index.ts:404` → `AgentHostClient.ts:47/57` `utilityProcess.fork('agent-host.js')` 拉起，即 **Electron utilityProcess 子进程（Node.js 环境），不是 Electron 主进程，不是渲染进程**——阻塞的是宿主子进程事件循环（期间宿主全部 IPC 派发/会话事件/调度 tick 排队，UI 不受影响），上限约 300ms，属已声明的手动路径专用取舍。该 idiom 在 electron 运行时的可用性已有实证（run-gatefix.log 三运行时 39/39×3 使用的同一 `sleep()` 实现）。**交错场景**：锁忙耗尽→`busy-exhausted`+WARN（R8 真实持锁进程验证）；释放后重试→`recorded`+落盘断言（R8）；等待期间他人抢锁→耗尽告警；fn 抛错→显式传播不吞；重复手动触发→submit 409 拒绝（entry.ts:272/499）。**无重复触发、无错误成功报告（除 G-1 口径注记）、无异常被吞**。

**F-1 生产日志（P1）**：sink 链路 = 原语全部 11 类事件（session-residue/gate-fail/gate-residue/holder-alive/reaping-gone/race-restored/restore-residue/acquire-exhausted/release-badtoken/release-noop/release-failed）→ 单一 `log` 闭包（pidLockDir.ts:159）→ cronTools.ts:160-165 分级映射（ERROR/CRITICAL→console.error、WARN→console.warn、其余→console.log，四级全覆盖、字段 JSON 全保留）→ 宿主 stdio pipe → AgentHostClient.ts:59-60 → 主进程 console。**生产 sink 真实生效的直接证据有两份**：R7（tests/cronRegistryLock.test.ts:119-136）经生产引擎单例断言 console.warn 捕获 `cron-lock.release-noop`；且全量日志 :404/:406 出现 R8/R9 运行期真实发射的 `[cron-lock] cron-lock.holder-alive {...}` 行——非注入 sink、非仅测试断言。未见事件遗漏或字段丢失。

**F-3（P2）**：undefined 的全部成因=acquire !ok 的九种 reason（含真忙与协议错误，见残留注记）；下一窗口重试调用链真实（registerCronRunner 60s interval → checkAndFire 孤儿判据 ：395）；孤儿两分支行为由 cronB1Reliability 测试锚定（全量日志 9/9 pass）；持续失败每 tick 重复 console.error，可识别。

**F-6（P2）**：两份留痕文件存在（17:36:44/45）；34 行失败打印=17 唯一（uniq -c 逐条=2）；我独立提取日志失败集与清单 diff 完全一致（仅行尾空格）；cron/registry/lock 相关失败=0（两文件 grep）；报告 §5 明确声明历史基线逐项同集合「无法证明」，未再声称 17 与 18 同集合。**未执行项（Vitest/Playwright/build）报告如实声明，未写入通过——核实一致**。

**H1（P1）**：见下方结论。

## 待验证事项

1. **H1 后 node/electron 回归缺失**（唯一硬性未闭环项，见结论）。证据链：pidLockDir.ts mtime 17:05:07；`results/bun.json` 17:05 + `run-h1-bun.log`「TOTAL 39/39 PASS」为 H1 后仅有的原语回归；`results/node.json`/`electron.json` 17:02、`results-phase0-final/` 全部 17:01、`run-gatefix.log` 16:24——**全部早于 H1**；`find tests/lockproto -newermt 17:05:08` 确认 17:05 后无任何 node/electron 运行产物。
2. 全量日志未记录所执行的命令行本身，「bun 全量」属性基于日志内容（160 文件、全 tests 目录、时间戳）静态推定，置信度高。
3. Vitest/Playwright/build 维持未验证状态（报告如实声明）。

## 结论

**CONDITIONAL PASS**——五项修复（F-1/F-2/F-3/F-4/F-6）经独立核实全部真实关闭，无 P0/P1/P2，四个 P3 均不阻塞；唯 H1 三运行时门禁仍未闭环，构成 Phase 1B 准入的剩余硬条件。不宣布放行。

**Phase 1B 最小必要前置事项**（仅一项）：H1 补丁（`removeUnparseableHolder`，pidLockDir.ts:546-554）落地后，补跑 node 与 electron 两运行时的 Phase 0 全量套件并留痕（现有 39 场景对坏-holder 通道零覆盖，建议同时补 `{torn`-holder fixture 场景；bun 侧 39/39 已闭环）。`counted` 字段、结构化 logger、G-1~G-4 均为非阻塞顺延项。

---

## 最终回复七项

**① 最终裁定**：CONDITIONAL PASS（无 P0/P1/P2；4 项 P3；F-1/F-2/F-3/F-4/F-6 全部关闭；H1 三运行时未闭环）。

**② 报告文件**：只读纪律不允许落盘，全文见上方，请调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1A_GATE_FIX_DELTA_REVIEW.md`。

**③ 五项关闭判定**：
- **F-1 已关闭**——生产引擎 cronTools.ts:159 接入四级映射 console sink，R7 经生产单例断言事件到达日志系统，全量日志另见真实 `[cron-lock]` 事件输出，11 类事件链路逐条核实无遗漏。
- **F-2 已关闭**——helper 单调用点接入 entry.ts:502，真实多进程 R8 验证 busy-exhausted/recorded/落盘三态，Atomics.wait 阻塞的是 utilityProcess 宿主子进程（非 Electron 主进程）且 ≤300ms+ε 有界。
- **F-3 已关闭**——孤儿分支 undefined→console.error（cronTools.ts:401），下一窗口自重试调用链与可识别性核实成立。
- **F-4 已关闭**——锁忙 WARN（cronRuns.ts:161）经 R9 真实持锁验证，返回形状不变、调用方契约零改动；counted 根治顺延 1B 属合理取舍。
- **F-6 已关闭**——两份留痕文件齐全，我独立复算 34 行打印=17 唯一且与清单逐条一致、零 cron/registry/lock 失败，「历史同集合无法证明」声明如实；仅报告数字 1336 应为 1339（G-2）。

**④ 新发现清单**：G-1/P3 `recorded` 口径含「条目已删未落盘」情形；G-2/P3 报告 tests 数 1336 与日志 1339 不符；G-3/P3 ≤300ms 口径仅指等待部分；G-4/P3 write 抛错时 runNow 报错但 run 已受理（现实性低）。均不阻塞。

**⑤ H1 与 Phase 1B 准入**：H1 三运行时**不满足**放行条件——H1 后仅 bun 有 39/39 证据（17:05），node/electron 全部证据（17:01/17:02/16:24）早于 H1，17:05 后无任何 node/electron 运行产物；「本轮未改原语」属实但不构成免测理由。**Phase 1B 尚不具备准入条件**，唯一剩余硬前置=补跑 H1 后 node+electron Phase 0 套件（建议附坏-holder fixture）。

**⑥ 工作区基线对比**：开工=branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、stash 0、`status --short -uall` 133 行；结束=branch/HEAD/staged/stash 完全相同，porcelain 快照逐字节相同（diff 判定 IDENTICAL）。审查期间零仓库写入：仅写 %TEMP%（基线快照、失败集合提取）；typecheck 为 `--noEmit`（exit 0，无输出无写入）；未运行任何测试、未覆写两份 F-6 证据文件、未执行任何 git 变更命令。
