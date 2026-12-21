# Phase 1B Batch 2 实施准备与验收方案（2026-11-05）

> 状态：**方案设计，未实施**。本轮零代码/测试改动、零测试执行（仅只读盘点）。等待实施授权。

## 1. 当前 Git 基线（实测）

分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、porcelain `-uall` **166 行**（与 Batch 1 收工+定向复审代存后的 166 一致，无漂移）。Batch 1 报告/测试/实现文件全部在位。

## 2. Batch 1 已有实现与证据盘点（实测核实）

**生产接入（已在位，本批不动）**：
- `cronTools.ts:57` 回调契约 `(prompt, schedule, entry: CronEntry, token: LockToken) => Promise<void>`；:159 `registryLockEngine`（触发锁与注册表锁共用实例=M-1）；:229-243 触发锁 token 化包装；:375-444 `checkAndFire` 所有权标志（local/handed-off）+ try/finally 全出口收口（含 M-5 env 屏障钩子）；:263-315 旧 B1 三函数零调用点（待退役，见 §8）。
- `entry.ts:113-147` cronRegister 契约第 4 参接入：done.then/catch 经移交 token 终态释放；`!entry` 防御出口释放；受理失败 rethrow 由 checkAndFire finally 兜底；:500-507 runNow 记账经 `recordManualFireAccounting`。

**测试资产（实测核实，非按文件名推断）**：

| 资产 | 内容 | 进程模型 |
|---|---|---|
| tests/cronFireLock.test.ts | F1 移交+uuid 一致 / F2 fresh-dedup 跨进程屏障（B1 :359 泄漏修复锚定）/ F3 受理失败释放 / F5 旧 token no-op / F6 记账抛错传播+移交态保持 | 真实入口 checkAndFire 进程内 + fresh-dedup 独立 worker 进程 |
| tests/cronRegistryLock.test.ts | Phase 1A 注册表锁 R1-R6（双进程 RMW 零丢失/占锁让出/抛错释放/旧 token/SIGKILL 接管/活锁保护） | 真实多进程 |
| tests/cronB1Reliability.test.ts | 跨实例 hold→SIGKILL→他实例接管受理（:178-199，token API 已适配）；孤儿分支；记账失败注入 | 真实多进程 |
| tests/cronB1InstanceWorker.ts | hold/release/takerace 模式 worker（token 捕获与释放已迁移） | 独立 OS 进程 |
| tests/cronMultiInstance.test.ts | fire 锁重复抢占/净化（token API） | 进程内 |
| tests/cronGateAgentEngine.integration.test.ts | A7 cron 会话闸门（真实 query 循环，2 tests） | 真实引擎 |
| e2e/cron-gate.e2e.spec.ts | A7 cron gate 真实应用流（种子 paused、cron.runNow、持久化无副作用） | 真实 Electron 应用 |
| tests/lockproto/ | Phase 0 原语 42 场景 ×3 运行时 | 独立进程矩阵 |

## 3. 覆盖与缺口矩阵

| 测试目标 | 已有测试 | 真实进程/入口 | 覆盖结论 | 缺口 |
|---|---|---|---|---|
| 多进程竞争（同 cron） | cronB1Reliability:178-199（hold→kill→接管）、cronMultiInstance | 独立 OS 进程 | **已有可靠测试** | 无 |
| 同任务重复触发防护 | 同上 + F2（fresh-dedup 泄漏修复） | worker 进程 + 进程内 | 已有可靠测试 | 无 |
| 不同任务并发 | cronB1Reliability:213（A 持锁 B 独立受理） | **单进程** | 只有单元级（无跨进程双任务并发） | P3 级：跨进程双 cron 并发（B2-A 可选加测） |
| SIGKILL 恢复（锁层） | cronRegistryLock R5（注册表）+ cronB1Reliability:178-199（触发锁） | 独立 OS 进程 | 已有可靠测试 | 无 |
| 活进程锁保护 | cronRegistryLock R6 + F2R + cronMultiInstance | 混合 | 已有可靠测试 | 无 |
| **done 正常移交（真实宿主链路）** | cronB1InstanceWorker release 模式（宿主收割**等价**）+ F1（进程内捕获） | worker 等价 | **只有等价锚定**（真实 submitCronRun+startRun 链路未锚定） | **B2-C-1** |
| **done 异常路径（真实宿主链路）** | 无（entry 契约 done 永不 reject；防御 catch 在位） | — | **尚未覆盖**（设计已声明 T5 弱锚定） | **B2-C-2**（等价覆盖，见 §4 说明） |
| 异常出口释放（checkAndFire 层） | F2/F3/E4/E5/F6 | 进程内 + worker | 已有可靠测试 | 无 |
| **真实调度入口全链路** | e2e/cron-gate.e2e.spec.ts（真实应用，但种子 paused、只验 A7 闸门与持久化，**无触发锁 token 生命周期断言**） | 真实 Electron 应用 | **尚未覆盖**（token 生命周期视角） | **B2-C-3** |

## 4. B2-A/B/C 最小验收场景

### B2-A 多进程竞争（缺口小：仅补「跨进程双 cron 并发」一项）

- **B2-A1**：双 worker 进程各持不同 cron 的触发锁并同时进入临界区（屏障=双方 ready 文件），断言：两 holder 并存、互不干扰、各自经 token 释放后两目录均清空。入口=checkAndFire 组合；进程=2 个独立 worker；屏障=ready 文件；断言=终态目录+holder uuid。
- **B2-A2（防误判）**：断言「重复触发被拒」用的是**他进程活 holder 的 holder-alive 拒绝**（非 sleep 时序）——复用 cronB1Reliability:178-199 模式即可，若复用则不新增。

### B2-B 异常退出与恢复（锁层已有；仅补「接管后该任务可正常受理」闭环）

- **B2-B1**：持锁 worker SIGKILL → 他实例接管（既有 ：178-199 已覆盖到接管成功）→ **新增闭环断言**：接管实例对同 cron 完成一次完整受理（runner 捕获新 token）→ 释放 → 终态目录空。证明接管后的锁可用于正常调度而非仅「可 acquire」。

### B2-C 真实调度入口与异步生命周期（核心缺口）

- **B2-C-1（done 正常完成）**：worker 以真实 cronRegister 等价链路（submitCronRun 不可脱离 host，故用**受理-收割等价**：runner 捕获 token → 模拟 run 异步执行 → done settle → 经 token 释放）双进程验证：持锁期间他实例 acquire 被拒（holder-alive）；收割释放后他实例可受理。锚定强度：多进程等价（真实 submit 链路留待真实入口 E2E）。
- **B2-C-2（done 异常/防御路径）**：等价 worker 中 done 双 settle（resolve 后再 reject）→ 释放恰一次（RL1）+ 他实例不受影响。声明：真实 Promise 恰一次 settle 由语言保证，此处锚定「重复通知无害」。
- **B2-C-3（真实入口 E2E 扩展）**：在 e2e/cron-gate.e2e.spec.ts 现有真实应用流上追加「未 paused 任务的自动触发」用例：种子改为可触发任务 + 断言 holder 出现/任务受理/runs.jsonl 落盘/锁终态。**前置依赖**：需确认 e2e 环境可控制调度 tick 与宿主存活（实施前先做一次可行性验证，若 e2e 无法稳定控制宿主生命周期，如实降级为「宿主等价 worker + 真实入口 checkAndFire」组合并声明锚定边界）。

### 明确不重复的部分

Phase 0 原语矩阵（42×3）、Phase 1A 注册表锁 R1-R6、Batch 1 F1-F6、孤儿 E4/E5——全部已有可靠证据，Batch 2 仅引用。

## 5. 必须修改的生产文件

**预计：零**。B2-A/B/C 全部通过测试侧实现（worker 模式扩展 + e2e 用例追加）。唯一可能触碰生产文件的例外：若 B2-C-3 可行性验证发现 e2e 需要暴露调度 tick 控制点，先报告再裁定，不擅自改。

## 6. 必须新增/修改的测试文件

| 文件 | 动作 |
|---|---|
| tests/cronB1InstanceWorker.ts | 新增宿主等价模式（B2-C-1/2） |
| tests/cronFireLock.test.ts 或新 tests/cronTriggerB2.test.ts | 新增 B2-A1/B2-B1 场景 |
| e2e/cron-gate.e2e.spec.ts | 追加 B2-C-3 用例（可行则） |

## 7. 明确不修改/不处理

G-1~G-4、F-4 counted、F-5 C4 文档漂移、N-1~N-3 记账更正后续、Automation 一次性任务/邮件/UI、调度架构重构、测试框架重构、Phase 0/1A/A7 重新全面验收。P3 登记顺延。

## 8. 实施顺序与停止条件

1. B2-C-1/2（宿主等价多进程，最高优先=真实缺口）。
2. B2-A1/B2-B1（跨进程双 cron+接管闭环）。
3. B2-C-3 可行性验证→可行则实施 e2e 扩展，不可行则如实降级并声明。
4. 全量回归（cron 子集+A7+B1）与报告。

停止条件：发现生产接入链路真实缺口需改生产代码、e2e 不可行、任何测试无法解释失败——停止报告，不扩大。

## 9. 预计新增测试数量及依据

**4-6 个**：B2-C-1、B2-C-2（宿主等价双场景）+ B2-A1、B2-B1（跨进程双场景）+ B2-C-3（1 个 e2e 用例，可行性验证通过才计）。依据=§3 矩阵仅 3 处真实缺口（真实宿主链路×2、跨进程双 cron×1、真实入口全链路×1），其余 9 行目标已有可靠测试——不为数量虚报。
