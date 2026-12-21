# Phase 1B Batch 2 独立代码审查报告（2026-11-05）

> 落盘说明：本文件由调度方（主会话）原样保存自 Pre-PR Reviewer 独立审查的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。

## 变更概述

Batch 2 为纯测试侧新增：`tests/cronTriggerB2.test.ts`（5 用例）+ `tests/cronTriggerB2Worker.ts`（hostcycle/singlehold/probe/dupsettle 四种在用模式）+ 计划/报告文档，另动了 `cronRegistryLockWorker.ts` 的 freshdedup tri-state 输出（上轮 BLOCK-1 归属）。生产代码经 mtime 与内容核实零改动（cronTools.ts 18:55:38、entry.ts 18:55:18、pidLockDir.ts 17:05:07、cronRuns.ts 17:32:35，均早于本批测试文件 22:04-22:16）。五个用例全部为独立 OS 进程 + 真实文件系统，经生产函数 `checkAndFire`/`acquireCronFireLock`/`releaseCronFireLock`（→ pidLockDir v2.1 引擎）执行。

## 审查范围

- **基线**：调度方给定 `feat/artifact-market` @ `de848821c1aeeb001e0f96f74d6934c529e48dd7`，实测一致；全部 Batch 2 文件为 untracked（无 git 基线 diff，F1-F5 未弱化只能对照现内容与 Batch 1 报告核对——现内容完整且断言强于 Batch 1 口径）。
- **风险评级**：中（无生产逻辑变化；但属并发锁协议的证据层，按深度执行）。
- **已审域**：通用与需求（需求逐字对照 + 调用链）；并发可靠（锁生命周期/接管链/屏障确定性——本批核心）；测试质量（新增 5 用例 + 恒真断言/无效屏障排查 + 11 次独立复跑）；回归兼容（F1-F6/E4/E5 未弱化、既有 B1 证据不重复计入）。
- **未审域**：安全权限（diff 无权限/文件写入面变化，测试 worker 仅写 gitignored 临时夹具）——一句话：无新增攻击面。

## 独立复算结果（关键证据）

| 命令 | 我的实测 | 报告声明 |
|---|---|---|
| `bun test tests/cronTriggerB2.test.ts` | 共 11 次：10 pass / **1 fail（A1）** | 5 pass / 0 fail |
| 13 文件全量子集 | 2 次：①**124 pass + 1 fail（A1）**+ 4 skip；②125 pass + 4 skip。总数 129/4skip 恒真 | 129 tests / 0 fail / 4 skip |
| `npx tsc --noEmit -p tsconfig.node.json` | exit 0，0 错误 | 0 错误 |

**129/4skip 总数可复算**（4 skip = AUTO-001 CAP_ONCE/CAP_MAXRUNS、AUTO-003、AUTO-007 门控 pin，与报告口径一致）；**"0 fail"不可稳定复算**，见 P2-1。

## 问题清单

### P2-1 A1 存在真实 flake：双 worker 启动期夹具写竞争 + readyA 屏障缺失（非阻断，须修复）

1. **标题**：A1 间歇性假失败——两个 singlehold worker 竞争覆写同一 crons.json
2. **严重度**：P2
3. **位置**：`D:\nexus\tests\cronTriggerB2.test.ts:103-107`；`D:\nexus\tests\cronTriggerB2Worker.ts:88`（singlehold 无条件 `writeCrons([cronId])`）
4. **触发条件**：两个 worker 几乎同时启动，各自用**只含自己 cron 的单条目**覆写同一个 `ws/.nexus/crons.json`。后写者若落在先启动者「writeCrons→loadCrons」微秒窗口之后，先启动者读到不含自己 cron 的文件 → `SINGLE_NOT_FIRED` exit 1 → 其 ready 文件永不出现
5. **预期 vs 实际**：预期（PLAN §4 B2-A1）「屏障=双方 ready 文件」确定性通过；实际失败时 `waitFile` 在 test.ts:106 15s 超时（实测错误栈），且 test.ts:106-107 连续两次 `waitFile(readyB)`——`readyA` 定义了、传给了 worker、**从未被等待**
6. **影响范围**：测试可靠性（假阴性，不产生假阳性——失败方向均为可见失败，绿灯时断言证明的性质成立）；使报告 §6「0 fail」与 §4「无任意 sleep 猜测竞态」的确定性声明不成立
7. **源码证据**：worker singlehold 首行 `writeCrons([cronId])`（cronTriggerB2Worker.ts:88）；test.ts:106-107 重复等待 readyB；hostcycle 模式不写 crons.json，故 C1/C2/B1/DUP 无此竞争
8. **复现**：`bun test tests/cronTriggerB2.test.ts` 循环 8 次，第 3 次 A1 fail（waitFile timeout at :106）；13 文件全量首跑 A1 fail（69.69ms）。实测失败率约 2/11 ≈ 18%，全量套件高负载下更易触发
9. **判断依据**：PLAN §4 屏障要求（①用户明确需求/授权方案）；测试质量领域规则——确定性屏障不得依赖启动时序（②技术必要条件）

**最小修复建议（测试侧两行级，待授权，不自行修复）**：① A1 父进程预写 `{crons:[A,B]}` 双条目，singlehold 在目标 cron 已存在时跳过 writeCrons（或加 skipseed 参数）；② 将 test.ts:107 重复的 `waitFile(readyB)` 改为 `waitFile(readyA)`。

### P3（顺延，不阻断）

| # | 一句话 | 位置 |
|---|---|---|
| P3-1 | 报告 §6「129 tests / 0 fail」不可稳定复算（随 P2-1 修复后须重跑并如实记录） | BATCH2_REPORT §6 |
| P3-2 | DUP 的「已有测试不能替代」理由不实：Batch 1 F5（cronFireLock.test.ts:127-140）已在触发锁上进程内锚定旧 token 迟到释放+holder uuid 无损；DUP 实际增量=跨进程隔离。另 DUP 未断言 t2 释放后的终态 GONE（可接受，终态已由 C1/C2/B1 覆盖） | BATCH2_REPORT §2；tests/cronTriggerB2Worker.ts:107-119 |
| P3-3 | probe 落盘 `rejected` 不含失败原因，持锁期拒绝证据无法从输出直接区分 holder-alive 与其他失败（在上下文中实为 holder-alive：holder 刚被父进程成功读取且 pid 活着）；输出 reason 可加固证据 | cronTriggerB2Worker.ts:103 |
| P3-4 | freshdedup 残留 `dbg` 诊断输出（.nexus 目录列举），与报告「临时诊断后移除，最终版无残留」字面不符（无害，断言用 toContain） | cronRegistryLockWorker.ts:106-108 |
| P3-5 | dualhold 模式为死代码（测试实际用两个 singlehold），头注释参数表与 5 参解构不符 | cronTriggerB2Worker.ts:9-10, 69-84 |
| P3-6 | 报告 §5「测试收尾清理自己创建的 ws」不实：清理只在下轮 freshWs 开头，无 afterEach 收尾（无害，tests/.tmp 已 gitignored） | BATCH2_REPORT §5；cronTriggerB2.test.ts:43-48 |
| P3-7 | C1/C2/A1/B1 未断言 worker 退出码（仅 DUP 查 code===0）；现有断言链无假阳性路径，属健壮性加固 | cronTriggerB2.test.ts 各用例尾部 |
| P3-8 | 报告 §9「porcelain 166→173」与实测 174 差 1 行（非本批路径漂移）；patchB2.mjs/patchDUAL.mjs mtime 落在本轮时段，报告将其归为「前轮遗留」不准确 | BATCH2_REPORT §9 |

## 待验证事项

无阻断级待验证。生产代码「本轮零改动」以 mtime 归属佐证（mtime 无法证明会话边界，与报告自述一致性高，置信度中高）。

## 五项交付问题逐条回答

**① 每个测试实际证明了什么**
- **C1**：受理移交真实发生（holder uuid = 回调捕获 token，字节级一致）→ 持锁期独立进程 acquire 被 holder-alive 拒绝 → settle 后经真实生产 `releaseCronFireLock` 释放至 GONE → 释放后另一进程可重新受理。done 生命周期本身是受控 Promise 模拟。
- **C2**：reject 分支（entry.ts:133-136 done.then 第二回调的等价）经同一真实释放通道释放，终态与 resolve 一致 GONE；reject 由合成 Promise 注入，释放链路为真。
- **A1**：两个独立 OS 进程各经生产 checkAndFire 受理并持有不同 cron 触发锁，A 释放后 B 的锁不受影响、随后 B 亦释放至 GONE——跨进程双任务互不干扰成立（绿灯时；有 P2-1 flake）。
- **B1**：持锁进程 SIGKILL 后 holder 残留（uuid 不变），另一真实进程经生产 RECOVER_DEAD 链（E1 dead→RV→R1→RV2→R2→R3→重建）接管、新 uuid 所有权断言、新 token 释放至终态 GONE。相比既有 cronB1Reliability:178-199（接管受理发生在测试进程内、无 uuid 所有权断言、无终态断言）是真实增量，无重复计入。
- **DUP**：同一 token 二次释放经 RL1 consumed 状态机 no-op（pidLockDir.ts:645，先于任何 fs 触达），盘上 holder uuid 仍为新 owner——旧 token 无法伤害新 owner；系 F5 的跨进程重锚定。

**② 真实执行的生产调用链**：checkAndFire 全路径（loadCrons→55s 去重→cronMatchesNow→acquireCronFireLock→锁内 fresh 重读→孤儿判据→回调 await→handed-off→updateCrons 注册表锁记账）；registryLockEngine.acquire 全链（mkdir 仲裁/P1-P3 link 发布/GATE/E1 holder-alive、E1 dead 接管链）；release RL0-RL4；registerCronRunner/stopCronRunner；updateCrons RMW。

**③ 仅宿主等价锚定**：done 的产生与 settle 时刻（真实链路=entry.ts submitCronRun 内 accepted→raceTurnOutcome→finishRun 的 IIFE，cronRegister 只消费其 settle）；真实 cronRegister 闭包（failStreak 记账、!entry 防御出口）未执行；60s checker tick、真实 Electron 宿主进程内收割时序未锚定。

**④ 宿主等价 vs 真实链路边界判定（一句话）**：实施方边界声明**属实且未夸大**——受理与释放两端为真实生产函数在真实多进程执行，唯独 done 生命周期为受控模拟；报告 §3/§5/§7 如实声明「宿主等价多进程锚定，非真实宿主进程内执行」，C-3 降级依据经我独立核实成立（e2e spec 自 11-04 未动、种子 paused、runNow 路径经 entry.ts:502 确认不持触发锁、无 tick 注入点）。

**⑤ 仍未覆盖**：真实宿主进程内 done 收割时序（C-3，已声明降级）；触发锁上的 RL2 uuid-mismatch 防线（浅克隆 token 绕 RL1 的第二防线，属 Phase 0 原语面）；DUP 未锚定 t2 释放终态（P3-2）。

## 结论

**CONDITIONAL PASS**

理由：无 P0/P1；Batch 2 核心目标（B2-C 宿主等价生命周期、B2-B 接管闭环）已获得真实、可复核、边界声明诚实的证据，129/4skip 与 typecheck 可复算；但 A1 存在实测约 18% 失败率的启动竞争 flake（P2-1），使报告「0 fail」不可稳定复算——须按最小修复建议修补后重跑并修正报告 §4/§6 表述，方可作为验收门禁。若团队标准为「交付测试必须 CI 稳定」，则 P2-1 升级为 BLOCK，直至两行级修复落地。不自行修复、不进入下一批、不宣布放行。

---

## 调度方七项交付

**① 最终裁定**：CONDITIONAL PASS（P2-1 A1 flake 非阻断但须修复后复跑；无 P0/P1）。

**② 报告文件**：未落盘（只读纪律），全文见上一节，请调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH2_INDEPENDENT_REVIEW.md`。

**③ 五测试各自证明（一句话版）**：见上文「五项交付问题逐条回答」①。

**④ 宿主等价边界判定（一句话）**：见上文 ④——报告声明属实，C1/C2 为「受理/释放两端真实生产函数 + done 生命周期受控模拟」的宿主等价多进程锚定，未伪装成真实宿主 E2E。

**⑤ 新发现清单**：

| 编号 | 级别 | 一句话 | 是否阻塞 |
|---|---|---|---|
| P2-1 | P2 | A1 双 worker 竞争覆写 crons.json + readyA 从未等待，实测约 18% flake（假阴性不假阳性） | 否（须修复后复跑，见最小修复建议） |
| P3-1~P3-8 | P3 | 报告 0 fail 不可稳定复算/DUP 理由不实/probe 无 reason/dbg 残留/死代码/收尾清理不实/退出码未断言/行数漂移 | 否，顺延 |

**⑥ Batch 2 放行意见**：P2-1 两行级测试侧修复（父进程预写双条目 + `waitFile(readyA)` 替换重复行）落地并复跑全量子集 0 fail 后，建议放行；放行的同时修正报告 §4/§6/§5/§9 的四处表述与实测不一致。

**⑦ 工作区基线对比（审查前 → 审查后）**：

| 项 | 前 | 后 | 一致 |
|---|---|---|---|
| branch | feat/artifact-market | feat/artifact-market | 是 |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | 同 | 是 |
| staged | 0 | 0 | 是 |
| `status --short -uall` | 174 行 | 174 行 | 是 |
| 生产文件 mtime | cronTools 18:55:38 / entry 18:55:18 / pidLockDir 17:05:07 | 未变 | 是 |
| 审查写入 | — | 零（仅测试复跑刷新 gitignored tests/.tmp，未触 results/ 证据、未写报告文件） | — |
