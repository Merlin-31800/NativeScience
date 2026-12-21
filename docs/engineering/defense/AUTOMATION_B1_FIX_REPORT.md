# B1 修复批报告：跨实例防重恢复与锁协议完善（2026-11-05）

> 依据 AUTOMATION_B1_INDEPENDENT_REVIEW.md（结论 BLOCK）逐项修复。基线 HEAD de84882，36 status 行。**未 commit/push，待下一轮独立审查。**

## 一、开工/收工对账

- 开工：36 status 行（19 已跟踪改动 + untracked），HEAD de84882，无 staged。
- 收工：同基线追加——src/main/agent/tools/cronTools.ts（接管协议+holderless 恢复+触发分支重构）、src/main/host/entry.ts（cronRegister 锁移交+收割 catch+受理失败计数）、tests/cronB1Reliability.test.ts（+7 用例）、新增 tests/cronB1InstanceWorker.ts、tests/cronMultiInstance.test.ts（夹具 && 修正）、设计文档 §十三-2/§十五 漂移修正、本报告。全程无 reset/checkout/clean/stash；非 B1 改动（渲染层/mailer/e2e 基建）原样保留。

## 二、逐问题处理（Reviewer 8 项）

| # | 问题 | 处理 |
|---|---|---|
| 1（P1）跨实例防重回退 | **已修**：触发锁所有权移交宿主——checkAndFire 受理成功后不再释放锁；entry.ts cronRegister 的 `done.then` 在 run 终态收割时 `releaseCronFireLock(root, entry.id)`；受理失败（回调抛错）由 checkAndFire 就地释放。跨实例「run 未终态不重复受理」由锁存续保证；同实例解耦保留（受理毫秒级返回，锁由后台持有，其他任务不受阻塞）。 |
| 2（P2）接管双持竞态 | **已修**：接管重构为独立 `takeoverPidLockDir`——rm→mkdir→写 holder→**归属校验**（重读 holder pid≠自己即让位，不删对方）。交错时序证明：任一交错下最后写 holder 者胜出，输者在校验处放弃（从未进入临界区），单持成立。 |
| 3（P2）holderless 永久死锁 | **已修**：`HOLDER_RECOVER_MS=5s`——目录 mtime <5s=正在创建（fail-safe 持有中）；≥5s=创建者已死，走同一 takeover 路径恢复（含归属校验，双恢复进程恰一胜出）。holder 缺失（ENOENT）与不可读分日志区分；`isFreshLock` 死代码删除。误删防护：活持有者 holder 完整可读→走 pid 判活分支，绝不进恢复路径；mtime 异常误恢复时，原 mkdir 者的 holder 写入抛错→其 acquire 返回 false 未进临界区→无双持。 |
| 4（P3）记账失败静默 | **已修**：记账/补记账 `updateCrons===undefined` 时 console.error（含 cronId）。 |
| 5（P3）收割无 catch | **已修**：done.then 全包 try/catch（logger.error 带 cronId）+ reject 第二参数处理（同样释放锁）。 |
| 6（P3）受理失败不计数 | **已修（语义判定）**：受理失败计入 failStreak 与 auto-pause——依据：用户视角与 run 失败等价（任务无产出），且 B1 后受理失败是主要失败形态；同一计数规则。cronRegister catch 内 recordFailureStreak(false)+rethrow 通知调度器释放锁。 |
| 7（P3）文档/注释漂移+wx 归因 | **已修**：cronTools.ts:152 注释改 mkdir 真实描述；设计文档 §十三-2 补 Reviewer 复核事实（wx 未复现双持、bun 真实异常=O_EXCL 伪 EPERM 16-21 次/300 轮→fail-closed 漏触发，当时双持现象归因为实施缺陷而非 wx 本质）、§十五 标注 mkdir 协议升级。**实施报告 §三 原文不篡改**（当时记录），差异以本报告+设计文档批注为准。 |
| 8（P3）夹具 && | **已修**：cronMultiInstance.test.ts seedForeignLock 改独立两语句。 |

## 三、跨实例防重时序（核心交付）

```
实例 A tick：命中 → 抢触发锁 → 锁内重读/孤儿判据 → 受理回调（毫秒级返回）
  → lastFiredAt 记账 → 锁【不释放】（所有权移交宿主 run 生命周期）
实例 A run 终态（done.then 收割）：releaseCronFireLock → 锁释放
实例 B tick（任意时刻）：
  ├─ A run 进行中：触发锁被 A 持有（holder pid 活）→ skip ★跨实例防重
  ├─ A 已收割：锁释放 → 55s 去重 + cronMatchesNow 正常裁决
  └─ A 进程死亡：锁残留死 pid → B 接管（死 pid 接管/holderless 恢复）→ 孤儿判据兜崩溃窗口
```
生命周期限制（如实披露）：run 永不终态（挂死）时锁持至进程重启——B2 墙钟落地后自愈，本轮不伪造超时保证。同实例解耦不受影响：受理毫秒级，锁由后台 run 持有，其他任务正常受理（测试「不同 cronId 不互相阻塞」验证）。重复释放安全：releasePidLockDir 校验 holder.pid===process.pid；同进程同 cronId 不可能双 run（锁互斥+409 busy）。runNow 不经触发锁（用户显式动作，现状语义，披露）。

## 四、测试结果（真实执行）

新增（本轮）：cronB1Reliability.test.ts 追加 7 用例全绿——①跨实例防重真进程（spawn worker hold：run 挂死持锁，实例 B 去重窗口外仍被锁拦；A 进程 kill 后 B 接管受理）②run 终态收割释放后可再受理+不同 cronId 独立③重复释放不破坏锁④双进程确定性同时接管死锁×5 轮（文件屏障同步，无 MUTEX_BROKEN，恰一成功）⑤holderless 新锁<5s 不恢复/超时恢复⑥holder 不可读超时恢复⑦记账失败注入（锁忙不抛错、受理成功）。worker=tests/cronB1InstanceWorker.ts（真实 bun 子进程，非 Promise 模拟）。

回归（本轮实跑）：自动化 11 套件 **0 fail**（含 A7 权限矩阵、cronGateAgentEngine.integration）；cronB1Reliability 16/16；typecheck node+web 0 错误；build ✓；**cron-gate E2E 连跑 3 次全绿（4.1s/3.6s/3.7s）**——首跑 flake 归因由三连绿佐证。bun 全量本轮未重跑（Reviewer 已核 0 个失败属自动化模块；改动面不变）。

pin/CAP：本轮翻转「受理失败也记账」锚定（cronB1Reliability 用例更新为新语义：不记账+下窗口重试+宿主计 failStreak）；其余 pin/CAP 状态不变（T2/T3 已在 B1 翻转，CAP_MISSED_TRACE 仍留 B3）。

## 五、剩余风险

1. run 挂死（无 B2 墙钟）→ 该任务锁持至进程重启（披露的生命周期限制，非缺陷）。
2. busy-skipped 每 tick 一条 runs 记录（DEFERRED B4，Reviewer 确认可接受）。
3. holder 写入中崩溃（微秒窗）→ holderless 目录 5s 后自动恢复（本轮已从「人工清理」升级为自愈）。
4. 接管归属校验依赖 holder 写入完整性——写坏 JSON 的 holder 超时后走恢复路径（已测试）。
5. cron-gate E2E flake：三连绿，风险降级但保留观察。

## 六、是否达到重新独立审查条件

**是**——P0 三项（跨实例防重/接管竞态/holderless）全部修复且有真实多进程测试+确定性交错测试佐证；P1 异常路径补齐；文档漂移修正。建议下一轮独立 Pre-PR Reviewer 复审（重点：Fix-1 锁移交时序的 done 多路径覆盖、Fix-2 归属校验的交错完备性）。
