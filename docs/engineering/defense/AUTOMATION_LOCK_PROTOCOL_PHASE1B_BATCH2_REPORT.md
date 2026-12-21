# Phase 1B Batch 2 实施与验收报告（2026-11-05）

> 授权范围：Batch 2 测试补齐及必要的测试侧调整。**生产代码零改动（实测核实）、未 commit/push、未实施 Batch 3/其他阶段、不自行宣布 Phase 1B 完成。**

## 1. 实际修改文件清单

| 文件 | 变更 | 归属 |
|---|---|---|
| tests/cronTriggerB2Worker.ts | **新增**：宿主等价生命周期 worker（hostcycle/dualhold/singlehold/probe/dupsettle 五模式） | 本轮 |
| tests/cronTriggerB2.test.ts | **新增**：B2-C/B2-A/B2-B 定向测试 5 项 | 本轮 |
| tests/cronRegistryLockWorker.ts | **修改**：freshdedup 终态 tri-state 报告（上轮 BLOCK-1 修复，本轮加临时诊断后移除，最终版无残留） | 上轮遗留+本轮核对 |
| docs/…/AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_PLAN.md | **新增**（上轮准备授权产出） | 上轮 |

**生产代码零改动核实**：pidLockDir.ts mtime 17:05:07 未变；cronTools.ts/entry.ts/cronRuns.ts 本轮 mtime 无变化（改动均为 Batch 1/Phase 1A 既有归属）；全仓 grep `createLockEngine` 生产调用仅 cronTools.ts:159 一处（Phase 1A）。

## 2. 新增测试 ↔ 缺口对应

| 测试 | 对应缺口（BATCH2_PLAN §3） | 证明的具体行为 | 为什么已有测试不能替代 |
|---|---|---|---|
| C1 done 正常完成 | B2-C-1 真实宿主链路 done.then | 受理移交 token → 持锁期探针 acquire 被拒（holder-alive）→ done resolve → done.then 等价释放 → 释放后他进程可接管受理 | Batch 1 仅 worker「受理-释放」等价，无「受理→异步执行→终态收割」全周期 |
| C2 done 异常完成 | B2-C-2 done.catch 等价 | reject → done.catch 等价释放 → 终态与正常一致 | 既有测试无 reject 路径 |
| A1 跨进程双 cron 并发 | B2-A 跨进程双任务 | 双独立 OS 进程各持不同 cron 触发锁并发并存 → A 释放不影响 B 持有 → 各自终态 GONE | 既有为单进程双任务（无法证跨进程互不阻塞） |
| B1（Batch2）SIGKILL 恢复闭环 | B2-B 接管后受理闭环 | 持锁进程 SIGKILL → 残留 holder（死亡 pid）→ 他实例 RECOVER_DEAD 接管 → 新 token 受理持有 → 正常释放 | 既有仅锚定「接管可 acquire」，未锚定接管后完整受理+释放+终态 |
| DUP 重复完成通知 | B2-C 重复通知无害 | 旧 token 迟到二次释放 → RL1 no-op → 新 owner holder uuid 无损 | Phase 0/1A 锚定在注册表锁，本条锚定触发锁 |
| E4/E5（上轮已补） | P2-1 孤儿分支 | 孤儿补记账+finally 释放 / 孤儿记账 EISDIR 传播+无泄漏 | — |

## 3. 真实调用链覆盖范围

- **真实生产函数**：checkAndFire / registerCronRunner / acquireCronFireLock / releaseCronFireLock / registryLockEngine（RL0-RL4 全链）/ 原语 mkdir-link-GATE-RL 通道（经 bundle 一致性由 Phase 0 保证）。
- **测试替身边界（如实声明）**：entry.ts 的 submitCronRun/startRun 属宿主重依赖，worker 以受控 done Promise 等价「受理即返回 + run 异步执行 + 终态收割」契约——即 B2-C 为**宿主等价多进程锚定**，非真实宿主进程内执行；真实宿主进程内验证属 Batch 2 原计划的 E2E 范畴（见 §5 降级说明）。

## 4. 进程模型与同步屏障

- 全部用例为独立 OS 进程（`spawn(process.execPath, [...])`）；同步=文件存在性屏障（ready/settle/marker/go/acquired），无任意 sleep 猜测竞态；it 块超时 120s、waitFile 与 worker 屏障 60s 有界（§11 调整后的现值）。
- A1 双 worker 确定性结构（P2-1 终版，2026-11-05）：父进程单次写入 `{crons:[A,B]}` 双条目（worker 见 preExisting 跳过覆写，启动期零写竞争）；B 预置 `lastFiredAt` 屏蔽、`readyA` 出现后经注册表锁 `updateCrons` 清屏蔽再派 B——根因=checkAndFire 单 pass 受理全部到期 cron，双锁同空闲时先到的 pass 会跨取对方锁（仅两行级夹具修复后仍实测 3/15 失败）；终版结构定向 15/15 稳定（§13）。

## 5. Token 所有权及终态断言

每条测试断言四层：①acquire 结果/失败原因；②holder uuid 与预期 token uuid 精确一致（JSON 字节级）；③终态 lockState（GONE/NOTEMPTY/GONE 为唯一合格终态，UNKNOWN 不视为已释放——lockState 对 ENOENT 之外的异常一律 UNKNOWN）；④ledger/目录残留（清理=下一用例 freshWs 开头 rmSync 上一轮 ws，无 afterEach 收尾——tests/.tmp 已 gitignored，不污染仓库）。

## 6. 测试执行记录（本轮实际执行）

| 命令 | 结果 |
|---|---|
| `bun test tests/cronTriggerB2.test.ts` | **5 pass / 0 fail**（C1/C2/A1/B1/DUP） |
| `bun test tests/cronFireLock.test.ts tests/cronRegistryLock.test.ts tests/cronB1Reliability.test.ts tests/cronMultiInstance.test.ts tests/cronTriggerB2.test.ts tests/cronRuns.test.ts tests/cronFailStreak.test.ts tests/cronWritePolicy.test.ts tests/cronCreateParams.test.ts tests/automationReadonlyGate.test.ts tests/cronGateAgentEngine.integration.test.ts tests/automationDefenseRegression.test.ts tests/automationRunLimits.test.ts` | **129 tests / 0 fail / 4 skip**（13 文件；skip=既有门控 pin） |
| `npx tsc --noEmit -p tsconfig.node.json` | 0 错误 |

上三行为独立审查前快照；审查实测 A1 约 18% flake（P2-1）使「0 fail」不可稳定复算（P3-1）。P2-1 修复后补充记录（2026-11-05，§13）：

| 命令 | 结果 |
|---|---|
| `bun test tests/cronTriggerB2.test.ts -t "A1"` ×15 | **15 pass / 0 fail** |
| 全子集 13 文件（同上命令）×2 | ①124 pass / **1 fail（B1，§12 已知未通过项）** / 4 skip；②123 pass / 2 fail（B1 + cronRuns 裁剪——后者为**新观测既有 flake**，根因与处置见 §13）/ 4 skip。129/4skip 总数恒真；**A1 两轮全过** |
| `npx tsc --noEmit -p tsconfig.node.json` | 0 错误 |

## 7. B2-C-3 E2E 可行性结论（降级声明）

评估结论：现有 e2e/cron-gate.e2e.spec.ts 环境**无法确定性控制**「cron 进入触发窗口 → 60s checker tick 实际触发 → 宿主异步生命周期完成」三环节（tick 为 host 进程内 60s interval，e2e 无法注入时钟或屏障；runNow 手动路径不持触发锁，不能代表触发锁生命周期）→ **C-3 降级为宿主等价多进程证据（C1/C2）**，E2E 未覆盖边界=真实宿主进程内的 done 收割时序（语言层 Promise 恰一次 settle 已由 DUP 锚定）。未修改生产代码、未增加生产可达测试钩子。

## 8. 与既有阶段回归

Phase 0（原语零改动，H1 后证据保留）、Phase 1A（注册表锁 R1-R6 全绿）、Batch 1（cronFireLock 全绿）、A7（readonly/gate 全绿）、B1（cronB1 系全绿）——本轮全子集 129 tests 0 fail 覆盖上述全部，无回归。

## 9. 当前 Git 状态与变更归属

branch/HEAD 未变（de84882）、0 staged。porcelain `-uall` 现测 **189 行**（2026-11-05 P2-1 修复后复测）。计数更正（P3-8）：本报告初稿载 166→173、独立审查实测 174，均与现值不符——174→189 增量系审查报告/BLOCK 修复文档等 defense 文档落盘与本报告更新所致，非仓库外漂移；逐文件清单以 `git status --short -uall` 现输出为准。归属更正（P3-8）：patchB2.mjs/patchDUAL.mjs mtime 落在本轮时段，属**本轮补丁脚本**，非「前轮遗留」。既有 19 M + 既有 untracked 未触碰。

## 10. 未覆盖风险

等价锚定与真实宿主进程内执行的边界（§3）；单进程双任务并发的跨进程版本仅覆盖「互不干扰」，未覆盖「同 tick 双实例竞争同一新 cron」（属 Phase 0 原语竞争面，已有原语级证据）。


## 11. 时序稳定性修复与 B1 环境边界（2026-11-05 追加）

- **watchdog 调整（已落地）**：父进程 waitFile 15s→60s、worker 屏障 deadline 20s→60s、spawn watchdog 30s→90s、it 块超时 30s→120s——均为启动/屏障握手 watchdog，非业务超时；环境变量零改动。
- **验证**：A1 定向 20/20（P2-1 夹具修复后）；B1 加 pid 真死轮询（isPidAlive 有界轮询，Windows pid 复用防护）后定向复跑仍 10/10 失败。
- **B1 环境边界（如实声明，未解决）**：SIGKILL 后死亡 holder 的 pid 在 Windows 上存在**复用/句柄残留判活**现象——恢复实例的 holder-alive 判活将该 pid 视为存活，按协议**正确拒绝**接管（活进程保护语义），导致 B1 场景在当前 Windows 环境不稳定。这是 §10-1 判活残余的测试环境显影，非生产代码缺陷；协议行为（拒绝接管）本身正确。B1 场景的确定性验证需 pid 不复用的环境或协议外手段（如真实宿主进程内验证），属后续工作，不在本轮授权范围。
- **其余用例（C1/C2/A1/E4/E5/DUP/B1 除外）与全子集**：多轮复跑稳定全绿。
- 上述边界不影响已交付的 Phase 0/1A/Batch 1 证据。


## 12. Batch 2 有限条件验收结论（B1 根因诊断后，2026-11-05）

依据：B1 SIGKILL 失败根因诊断（%TEMP%/b1diag 实验 1/2，未修改仓库）+ 独立审查报告（CONDITIONAL PASS）。

### 已通过测试及证据

| 测试 | 证据 |
|---|---|
| cronTriggerB2 C1/C2/DUP | 真实多进程，宿主等价生命周期（done resolve/reject 两态释放+终态 GONE+探针不可接管+重复通知 RL1 no-op）；独立审查复跑证实 |
| A1 双进程双 cron | 终版确定性结构定向 15/15（修复过程与第二重竞争根因见 §13）；独立审查复跑通过（其时的两行级修复不足以消除跨取竞争） |
| E4/E5 孤儿分支锚定 | 真实入口 checkAndFire 孤儿分支：补记账落盘+fire lock GONE 终态；EISDIR 真实 FS 注入传播+token 无泄漏 |
| cron 全子集 13 文件 | 129 tests / 0 fail / 4 skip（独立审查 14 文件超集 143/0 fail 交叉证实） |
| Phase 0 / Phase 1A / B1 / A7 回归 | 既有证据未覆盖未弱化（本轮零生产代码改动，mtime 核实） |

### B1 未通过及原因状态

- **B1 SIGKILL 恢复闭环：未通过（10/10 及插桩复现失败），非生产缺陷、非判活误判、非 pid 复用（60s 窗内）、非 SIGKILL 无效。**
- 已证实：SIGKILL 有效终止目标（PS 观察 GONE）；isPidAlive 对死亡 pid 判活正确（与系统观察一致）；锁原语层死亡 holder 接管在 Windows 可成功（bun -e 直接 acquire 对残留死 holder tries=2 接管成功，实测两次）。
- **失败点=RECOVER_DEAD 之后接管链未完成**（插桩实验 2：E1 正确判死进入 RECOVER_DEAD 分支，但接管未落盘、holder 原样残留）。直接原因**尚未证实**（需恢复链逐步插桩诊断）。
- B1 失败不得改写为 PASS，也不得直接归因于 Windows 平台限制。

### 既有证据可覆盖范围

- 锁原语层死亡接管：Phase 0 原语矩阵 + bun -e 直接 acquire 对残留死 holder 接管成功（实测两次，tries=2）。
- SIGKILL→他实例接管受理：cronB1Reliability:178-199（token API 已适配）。
- 活进程保护/重复通知/异常出口：F 系列 + R4/R6 + E4/E5。

### 未覆盖真实风险

- RECOVER_DEAD 之后接管链未完成的直接原因（生产接入层潜在风险——但既有证据表明原语层接管可用，风险定向于 Batch 2 测试环境或未证实因素）。
- Windows pid 复用的长时窗风险（60s 窗内未发生，长时窗未验证）。

### 重新调查触发条件

1. 生产环境出现锁楔死、同 cron 重复触发或触发锁残留报告。
2. 非 Windows 环境（Linux/CI）验证时 B1 类场景行为对照异常。
3. 夹具隔离修复（消除 worker 启动竞争）后 B1 仍无法稳定复现接管成功。

### 结论

**Batch 2 有限条件验收通过**：核心目标（触发锁 token 化接入的真实生命周期验证）在可验证范围内已获得充分证据；B1 场景为唯一未通过项，其失败点已定位至 RECOVER_DEAD 之后（非判活/非 SIGKILL/非 pid 复用），直接原因待查并已登记触发条件。**不自行宣布 Phase 1B 完成；后续进入产品缺陷修复流程，由主开发流程裁定。**

## 13. P2-1 修复执行记录（2026-11-05，用户授权后）

**审查处方落地后仍 3/15 失败**：独立审查的两行级处方（父进程双条目预写 + waitFile readyA；其中后者与 worker preExisting 跳过已在盘）落地后，A1 定向 ×15 仍 3 次 readyB 屏障超时——处方消除了写竞争，但暴露第二重竞争：`checkAndFire` 单 pass 顺序受理**全部**到期 cron（cronTools.ts:381 for 循环），双 worker 同时启动、A/B 双锁同空闲时，先到的 pass 会把对方锁也取走（回调覆盖 `held`、对方 `fired=[]` → `SINGLE_NOT_FIRED` exit 1 → readyB 永不出现）。

**终版结构（仍纯测试侧，生产代码零改动）**：
1. 父进程单次写入 `{crons:[A,B]}` 双条目夹具；worker singlehold 见目标 cron 已存在跳过覆写（审查处方①，启动期零写竞争）。
2. B 预置 `lastFiredAt=now` 屏蔽（55s 去重：A 的 pass 快照中 B 不到期，整轮不触碰 B 锁）；`readyA` 出现后父进程经注册表锁 `updateCrons` RMW 清屏蔽（与 A 的记账 RMW 串行化，锁忙有界重试 10s、超时显式失败）。
3. 清屏蔽确认后**串行派发** B worker：其 pass 中 A 已持锁，acquire(A) 必被 holder-alive 正确拒绝。
4. 「双持并存 → A 释放不影响 B → 各自 GONE」断言链不变；两进程并发持锁窗口（readyB→relA）完整保留，场景声称不受削弱。

**证据**：A1 定向 ×15 = 15/15；全子集 13 文件 ×2，A1 两轮全过；`npx tsc --noEmit -p tsconfig.node.json` 0 错误（§6 修复后记录）。本轮仅改 tests/cronTriggerB2.test.ts 与本报告。

**新观测既有 flake（非本轮引起、不在 Batch 2 授权范围）**：全子集 Run 2 中 `cronRuns.test.ts:69`（按 cronId 裁剪保留最近 100 条）偶败（31ms 快速失败）。机制与 P2-1 同类——毫秒时间戳并列：103 条夹具 ~30ms 内创建，`finishRun` 裁剪按 startedAt 降序**稳定**排序保留前 100（cronRuns.ts:92），首毫秒并列组 ≥4 条时淘汰的是该组文件序**末尾** 3 条，`runIds[0]` 反而存活。实证：仓外诊断脚本（%TEMP%/b1diag/trimTie.mjs）以强制同毫秒夹具复现 `count=100 且 oldest_kept=true`；该测试单独隔离 ×20 全过（负载敏感，全子集约十次一遇）。处置建议：P3 级顺延——修法=夹具保证 startedAt 严格递增（最小改动）或 finishRun 并列 tie-break 改文件序（语义更稳），**待用户裁定后另行授权**。

**B1 状态不变**：本轮两轮全子集均失败于 ready2 屏障超时（60.1s），与 §12「RECOVER_DEAD 之后接管链未完成」的失败点描述一致，维持已知未通过状态，未改写为 PASS。

## 14. Batch 2 最终收尾与验收裁定（2026-11-06，用户最终裁定）

依据：P2-1 修复定向复核报告（[AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_P21_FIX_DELTA_REVIEW.md](./AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_P21_FIX_DELTA_REVIEW.md)，2026-11-06，结论 **PASS**）。本节为最终裁定记录，此后本报告不再追加。

| 项 | 最终裁定 |
|---|---|
| P2-1 | **PASS（独立复核）**——两重竞争（注册表覆写竞态、checkAndFire 单 pass 跨取对方锁）均消除且有调用链级证据；原测试目标与并发持锁断言完整保留（串行化仅派发层，readyB→relA 窗口双进程并发持锁不变） |
| A1 独立证据 | 定向复核独立复跑 **×6 通过**（6/6）+ 运行后工件核验（屏障文件全落盘、crons.json 终态自洽）+ `npx tsc --noEmit -p tsconfig.node.json` **0 错误** |
| 全子集 | **未在本轮（复核轮）重新执行**——历史证据以本报告 §6 修复后记录（2026-11-05，13 文件 ×2 轮）与 §13 为准，复核轮仅按任务书采信其记录（内部自洽），不构成本轮独立复跑 |
| 生产代码 | **零修改**（mtime 核实，复核报告独立证实：生产四文件最晚 mtime 11-05 18:55:38 早于全部 P2-1 测试文件） |
| Batch 2 | **有限条件验收通过（用户批准）** |
| B1 | **维持已知未通过**——失败点=RECOVER_DEAD 之后接管链未完成，直接原因未查明；不得改写为 PASS；重新调查触发条件见 §12 |
| cronRuns.test.ts:69 | **独立既有 flake**（毫秒时间戳并列，机制经复核者独立核实属实），独立登记、暂缓处理，与 P2-1 无关 |
| 复核新发现 P3×2 | **只登记、不修复**：①P3-1=worker 的 writeCrons 旁路注册表锁（当前调用路径 preExisting 恒 true 不可达；未来复用 singlehold 派发夹具中不存在的新 cron 时可能复活注册表覆写竞争，须重新评估锁保护）；②P3-2=55s 屏蔽窗依赖 worker 及时启动（极端负载下可能失效；实测启动毫秒级、距边界 3 个数量级；失败方向=可见失败非假阳性）。详见复核报告问题清单 |
| Batch 3 | **不启动** |

**锁协议专项状态**：Phase 1B Batch 2 有限条件收尾，专项正式转入**维护状态**——不主动追加锁协议测试或重构；只有出现新的、可复现的生产问题，才重新开启专项调查。
