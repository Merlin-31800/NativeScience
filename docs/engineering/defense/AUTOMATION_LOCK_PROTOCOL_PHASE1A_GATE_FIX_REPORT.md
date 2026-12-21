# Phase 1B 准入前置修复报告（F-1 / F-2 / F-3 / F-4 / F-6，2026-11-05）

> 范围：处理 Phase 1A 审查三前置 + 相关 P3 核实。**未实施 Phase 1B、未动触发锁/cronRunnerCallback/B2/A7、未 commit/push、不宣布 1B 放行。**

## 1. 开工/结束 Git 状态

| 项 | 开工 | 结束 |
|---|---|---|
| branch / HEAD | feat/artifact-market @ de84882 | 同（未变） |
| staged | 0 | 0 |
| porcelain `-uall` | 129 行 | 133 行（+ 本报告 + patchPre1B/patchmem3/patchmem4 补丁脚本；`*.log` 与 `.tmp/` 被 .gitignore 忽略；逐项可归属） |

## 2. F-1 修复（生产 log sink）

- **修复前**：`cronTools.ts` `createLockEngine()` 无参 → §4.6 全部协议事件发往空函数（审查实测确认）。
- **修复后**：`createLockEngine({ log })`，分级映射 console（ERROR/CRITICAL→console.error、WARN→console.warn、INFO→console.log），格式 `[cron-lock] <event> <JSON fields>`；与 cronTools 既有日志面（console.\*）一致；不吞异常（console 实现不抛）。测试 sink 注入能力不受影响（原语 `opts.log` 契约未动）。
- **实测验证**（新增 R7，`tests/cronRegistryLock.test.ts`）：经生产引擎 acquire → 移除 holder → release → 断言 console.warn 捕获到 `cron-lock.release-noop`——**协议事件确实到达日志系统**；正常 acquire/release、恢复、清理失败、残留、异常路径的事件发射已在 Phase 0 G 系列（session-residue/gate-residue/race-restored/release-failed 断言）覆盖，生产 sink 为同一事件流。

## 3. F-2 修复（runNow 记账）

- **修复前**：`entry.ts:501-505` 手动触发 lastFiredAt 记账不检查 undefined、无日志——锁忙时静默丢失，55s 去重锚缺失 → 手动高频触发可重复执行。
- **修复后**：新增导出 helper `recordManualFireAccounting(ws, write, attempts=3, delayMs=150)`（cronTools.ts，Atomics.wait 有界阻塞重试，总时长 ≤300ms，仅用于手动触发路径），返回 `'recorded' | 'busy-exhausted'`；entry.ts runNow 改用 helper，`busy-exhausted` → `logger.warn('HostCron', ...)`。幂等性：write 对同一任务写同一 lastFiredAt 值，重复执行无害；重复触发保护=lastFiredAt 落盘后 55s 去重锚生效（R8 断言落盘）。
- **实测验证**（新增 R8）：锁忙（真实多进程 hold worker）→ `busy-exhausted`；释放后重试 → `recorded`；lastFiredAt 落盘断言。

## 4. F-3 / F-4 核实与处理

- **F-3 已修**（最小）：孤儿记账分支（cronTools.ts）捕获返回值，undefined → console.error（孤儿条件持续成立时下一窗口自重试，日志补齐可观测性）。
- **F-4 已修**（最小，返回形状不变）：recordFailureStreak 锁忙分支补 console.warn（`[cron] failStreak 记账失败（注册表锁忙），该次失败计数未补记：<id>`）。核实结论：调用方（entry.ts:123/137）仅消费 autoPaused，返回形状不可变（否则跨模块契约变更）；**该次失败计数确实不会被补记**（收割回调单次触发），极端连续锁忙可推迟 auto-pause——语义塌缩的根治（counted 判别字段）需改返回契约，超出本轮最小范围，标记为 Phase 1B 接口评审顺带项。实测验证（新增 R9）：锁忙 → 返回形状不变 + WARN 可观测。

## 5. F-6 全量失败清单留痕（本轮实际执行）

- 留痕文件：`tests/lockproto/.build/bun-full-p1bgate.log`（完整输出）+ `tests/lockproto/.build/bun-fail-list-20261105.txt`（去重失败清单）。
- **本轮实测**：bun 全量 1336 tests → 失败打印 34 行 = **17 个唯一失败**（bun 对每个失败打印两次），**17/17 全部为存量环境性类别**（真实华中科技大学博士学位论文 docx 端到端 / Word 页眉契约 / R6 Task 真实后台 / R7 Skill / R8 docx_image_search / E2E 网关 5s 超时 / AgentEngine E2E / Skill 截断），**0 个 cron/registry/lock 相关失败**。
- **基线差异 honest 声明**：Phase 0 前基线（17 fail/1330 tests）的原始失败清单未留痕（当时仅口头/记忆记录），**逐项同集合无法证明，标记为无法证明**；可证明的是：本轮 17 个唯一失败全部落入既有环境性类别、零新增 cron/registry/lock 失败；17 vs 18 的历史差异属「不同测试总数（1330 vs 1336）+ 未留痕」的不可比口径，不再引用。

## 6. 回归结果（本轮实际执行）

- Phase 1A 注册表锁：`tests/cronRegistryLock.test.ts` **R1-R9 9/9 PASS**（含新增 R7/R8/R9）。
- Phase 0 原语：本轮未改原语模块（N-1/N-2/H1 已在 GATE 修复轮完成并有回归）；既有 `results/`（H1 后 bun 39/39）与 `results-phase0-final/`（三运行时备份）证据保留未覆盖。
- A7/B1 回归：`automationReadonlyGate + cronGateAgentEngine.integration + automationDefenseRegression` = 54 tests **0 fail**；`cronB1Reliability + cronRegistryLock + cronRuns + cronFailStreak + cronMultiInstance` = 36 tests **0 fail**。
- typecheck（tsconfig.node.json）：0 错误。
- **未执行**：Vitest、Playwright、build——如实声明未验证，不写入通过。

## 7. 未验证事项与剩余风险

- F-4 语义塌缩根治（counted 判别字段）未做——需改返回契约，Phase 1B 接口评审顺带。
- F-3 孤儿补记账的失败日志为新增，孤儿自愈语义本身未变；「孤儿条件持续成立时下一窗口重试」依赖调度 tick，无专项多进程测试（静态推演）。
- F-2 helper 的阻塞式等待（≤300ms）仅适用于手动触发路径；调度自动路径维持既有「下一窗口自然补记账 + console.error」语义未动。
- 生产 log sink 走 console——与 cronTools 既有日志面一致；若宿主后续引入结构化 logger，一处替换即可。

## 8. 修改文件清单

`src/main/agent/tools/cronTools.ts`（F-1 sink + F-2 helper + F-3 日志）；`src/main/host/entry.ts`（F-2 接入 + import）；`src/main/agent/tools/cronRuns.ts`（F-4 WARN）；`tests/cronRegistryLock.test.ts`（R7/R8/R9 + import）。**未触碰**：触发锁、cronRunnerCallback、A7、B2、其他模块。

## 9. 结束基线

porcelain `-uall` 133 行（129 + 本报告 + patchPre1B/patchmem3/patchmem4 脚本）；0 staged；HEAD `de84882` 未变。**停止，等待独立 Pre-PR Reviewer 审查；不自行宣布 Phase 1B 放行。**
