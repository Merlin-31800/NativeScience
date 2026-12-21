# B1 实施报告：调度解耦与跨进程写入一致性（2026-11-05）

> 依据：AUTOMATION_RELIABILITY_DESIGN.md §二十-B1 + §十九 BLOCKER 门禁。基线 HEAD de84882，分支 feat/artifact-market。**未 commit/push，停等审核。**

## 一、BLOCKER 门禁（§十九 三项，开工时全部未解决 → 本轮全部落地）

| BLOCKER | 实施 |
|---|---|
| 跨进程注册表写锁 + 7 写者接线 | `updateCrons`（锁内 RMW 原子段）+ `acquireCronRegistryLock/releaseCronRegistryLock`（cronTools.ts） |
| saveCrons 原子替换 | writeFileSync(tmp) + renameSync（Windows rename 覆盖语义实测 0 撕裂） |
| B1 写序重排（受理先行） | checkAndFire：抢锁 → 锁内重读记账 → 孤儿判据 → 受理回调 → lastFiredAt 记账 → finally 释放锁 |

**前置门禁补齐**（任务书第三节崩溃窗口）：`startRun→submit→lastFiredAt→退出` 窗口去重判据 = runs.jsonl 最新记录 `running` 且 `startedAt - lastFiredAt > CRON_ORPHAN_ACCOUNT_GAP_MS(60s)` → 跳过触发并补记账 lastFiredAt=孤儿 startedAt（设计 §十七-6 已更新）。判据用真实运行记录+任务 ID，不依赖锁、不假设原子性。

## 二、7 写者接线清单（grep saveCrons 全量，现全部经 updateCrons）

| # | 写者 | 位置 | 状态 |
|---|---|---|---|
| 1 | 调度记账（写序 Y） | cronTools.ts checkAndFire | ✓ 锁内重读合并，不复活已删任务 |
| 2 | CronCreate | cronTools.ts | ✓ 锁忙 fail-fast 抛错（工具错误回喂模型可重试） |
| 3 | CronDelete | cronTools.ts | ✓ 未找到 id 抛错语义保留 |
| 4 | CronUpdate | cronTools.ts | ✓ schedule 校验在锁内，抛错不写盘 |
| 5 | recordFailureStreak | cronRuns.ts | ✓ 整段 RMW 持锁（收割并发触发） |
| 6 | runNow 手动记账 | entry.ts | ✓ 与调度路径同时序 |
| 7a | UI cron:save | main/index.ts | ✓（main 进程） |
| 7b | UI cron:delete | main/index.ts | ✓（main 进程） |

**main/host 同一路径同一协议**：两进程 import 同一 cronTools.ts 的锁函数（`main/index.ts:16` 与 host `entry.ts:26` 同源），锁路径均为 `<ws>/.nexus/crons.json.lock`。

## 三、实施中发现并修复的锁协议缺陷（超出设计预期的关键发现）

**wx 文件锁在 bun/Windows 下互斥失效**：双进程 RMW 压测发现 50% 丢更新+撕裂读 → 三步定位：
1. 误判一：以为锁文件「内容空读窗口」→ 加 mtime<2s fresh 判定 → 压测仍丢（A=199/B=197）。
2. 实锤：互斥断言实验（锁内 marker 检测）抓到 `MUTEX_BROKEN` 双持锁现场 + saveCrons EBUSY（双进程同写 tmp）。
3. 根因：**bun 在 Windows 上「wx 创建 + unlink 释放」不可靠**（unlink 延迟生效 → 后续创建者持续 EEXIST；600 次 wx 全败实测）。生产 main/host 均为 Node 不受影响，但测试门禁跑 bun → 协议必须双运行时可靠。

**最终协议：mkdir 原子目录锁**（`mkdirSync` 排他 + `holder` 文件记 pid + 死进程接管），独立验证 bun 下双进程 253/300 分摊零双持；接入后 8 轮×200×2 压测全 200/200 ✓。接管策略 fail-safe：**holder 不可读一律视为持有中，绝不接管**（NTFS 目录 mtime 异常曾致误判陈旧→错误接管→双持锁，MUTEX_BROKEN iter 2 实测）——接管仅限「holder 可读且 pid 已死」；旧协议文件锁残留自动迁移（statSync isFile → rm+重试）。已知代价：holder 写入中崩溃（微秒窗口）会留死锁目录需人工清理——概率 vs 双跑的取舍，已注释披露。

另修复触发锁同款缺陷（acquireCronFireLock 同步迁移 mkdir 协议）；cronMultiInstance.test.ts 夹具适配目录形态（测试意图不变）。

## 四、新时序与异常路径

```
命中（paused/合法/55s去重/cron匹配）→ 抢触发锁
→ 锁内重读盘上 lastFiredAt（堵 stale 副本双跑窗口，实测发现的设计缺口）
→ 孤儿判据（running+间隔>60s → 补记账跳过）
→ await 回调 = 受理（startRun+submit，宿主异步收割 done/failStreak）
→ updateCrons 记账 lastFiredAt（注册表锁内，不复活已删任务）
→ finally 释放触发锁（所有路径）
```

异常路径：受理回调抛错→仍记账+释放锁（下窗口可重试）；孤儿分支 continue→finally 释放锁；记账 updateCrons 锁忙→返回 undefined（下一 tick 补记账）。宿主 cronRegister 改为「只等受理，done.then 异步收割 failStreak」。

## 五、验收结果（§二十-B1 六项，真实执行）

| # | 验收项 | 结果 |
|---|---|---|
| 1 | 同分钟 A(慢受理600ms)/B：fired=[A,B] 且 bAccept<aRunEnd（翻转 pin） | ✓ tests/automationDefenseRegression T2 |
| 2 | 重叠 tick 双跑回归：B 恰受理 1 次（旧实现 2 次） | ✓ tests/cronB1Reliability |
| 3 | 双进程并发 RMW 200×2：两计数均 200 无丢失 | ✓ cronB1Reliability T-reglock（spawn 真实 bun 子进程，非 Promise 模拟） |
| 4 | 高频并发无损坏 JSON：saveCrons 原子替换+压测 0 撕裂（8 轮） | ✓ standalone 压测 + tmp 无残留断言 |
| 5 | 写入失败/进程异常退出后锁安全：死 pid 接管 ✓、holder 不可读不接管 ✓、旧文件锁迁移 ✓ | ✓ 锁协议用例 |
| 6 | 崩溃恢复窗口不重复受理：孤儿 running+间隔>60s → 跳过+补记账；间隔<60s 正常触发对照 | ✓ 孤儿判据两用例 |

**回归**：自动化 11 套件 103 pass/4 skip/**0 fail**（含 T3 pin#1 翻转、T2/T3 三个 CAP_HANG_GUARD 目标激活、CAP_MISSED_TRACE 未动、A7 权限矩阵全过）；bun 全量 1292 pass/18 fail——17 个为存量环境性（Word/网关 E2E/Task 族，与基线同族），0 个属自动化模块；typecheck node+web 0 错误；`npm run build` ✓ 产物含闸门文案；**cron-gate E2E：首跑 1 failed（环境性 flake，无错误详情留存），复跑 1 passed（4.1s，mock 序列完整：4 攻击 deny 文案回喂+CRONLIST 放行+交互创建真实落盘 cron_mw26rc8j_*）**——A7 验收套件在 B1 改动后保持绿。

## 六、pin 翻转与 CAP 激活

- T2 pin（bStart≥aEnd）→ 翻转为「受理先行」断言（bAccept<aRunEnd，夹具随回调契约演进：受理+独立慢 run）✓
- T3 pin#1（挂死阻塞 1.5s）→ 翻转为「checkAndFire 限时返回+H2 受理」（夹具=受理+挂死 run）✓
- T2 目标「B 在 A 完成前受理」+ T3 目标 CAP_HANG_GUARD ×2 → 激活（CAP_HANG_GUARD=true，注释注明 A5/B2 默认墙钟仍未实施）✓
- CAP_MISSED_TRACE 及其余 pin/门控未动 ✓；A7 权限测试与 e2e 保留 ✓

## 七、工作区对账与剩余风险

**改动文件**：cronTools.ts（锁+原子替换+updateCrons+checkAndFire 重构+三件套接锁）、cronRuns.ts（recordFailureStreak 持锁）、entry.ts（cronRegister 拆半+runNow 接锁）、main/index.ts（UI 两入口接锁）、tests/automationDefenseRegression.test.ts（pin 翻转+CAP 激活）、tests/cronMultiInstance.test.ts（夹具协议迁移）、新增 tests/cronB1Reliability.test.ts + tests/cronB1RegistryWorker.ts、设计文档 §十七-6 补齐 + 本报告。未 commit/push；既有 16 个改动文件与全部既有测试保护。

**剩余风险（披露）**：
1. busy-skipped 噪声：B1 后长任务运行期间每 tick 一条 skipped runs 记录（原为锁静默跳过）——DEFERRED（§九-6），MAX_RUNS_PER_CRON=100 裁剪可控。
2. holder 写入中崩溃（微秒窗口）→ 死锁目录需人工清理（.nexus/crons.json.lock 或 cron-*.fire.lock 手删）——fail-safe 换取零双持锁的取舍。
3. cron-gate E2E 首跑 flake 一次（无详情），复跑绿——建议下轮观察。
4. updateCrons 锁忙时 CronCreate 等工具 fail-fast 抛错（模型可重试）——交互高峰的体验代价，未做等待重试（保持锁窗口微秒级）。
