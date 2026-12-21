# Phase 1B Batch 2：P2-1 修复定向复核报告（2026-11-06）

> 落盘说明：本文件由调度方（主会话）原样保存自 Pre-PR Reviewer 独立定向复核的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。任务书由用户 2026-11-06 下达（只复核 P2-1，不第三轮完整审查，不开发不改仓库）。

## 变更概述

P2-1 修复为纯测试侧改动，落在两个 untracked 文件：`tests/cronTriggerB2.test.ts` 的 A1 用例重写为四步确定性结构（父进程单次预写 `{crons:[A,B]}` → B 预置 `lastFiredAt` 屏蔽 → `readyA` 后经注册表锁清屏蔽 → 串行派发 B），`tests/cronTriggerB2Worker.ts` 的 singlehold 模式增加 preExisting 跳过覆写。生产代码零改动（mtime 核实），A1 断言链（双持并存→A 释放不影响 B→各自 GONE）完整保留。

## 审查范围

- **基线**：调度方给定 `feat/artifact-market` @ `de848821c1aeeb001e0f96f74d6934c529e48dd7`，实测一致（`git rev-parse HEAD` 匹配）；全部 Batch 2 文件 untracked，无 git diff 基线，复核以现内容对照两份报告的声明执行。
- **风险评级**：中——无生产逻辑变化，但属并发锁协议的证据层，修复本身是并发夹具结构，按并发深度执行。
- **已审域**：通用与需求（修复处方逐条对照）；并发可靠（两重竞争的触发链逐条读通：cronTools.ts:379 快照加载 / :384 55s 去重 / :387 acquire / :433 记账 RMW / updateCrons :193-207 注册表锁；worker.ts:89-91 preExisting）；测试质量（断言链完整性、屏障真实性、独立复跑 6 次 + 工件核验）。
- **未审域**：安全权限、回归兼容——本轮 diff 仅动测试夹具与测试 worker，无权限面、无既有行为删除；一句话：无新增攻击面与回归面。

## 问题清单

### P3-1（加固建议，非阻断）singlehold 的 writeCrons 旁路注册表锁——当前不可达，未来复用有复活竞态的可能

1. **标题**：worker 的 `writeCrons` 直接 `fs.writeFileSync` 写 crons.json，不经 `updateCrons` 注册表锁
2. **严重度**：P3
3. **位置**：`D:\nexus\tests\cronTriggerB2Worker.ts:30-37`（旁路写），`:89-91`（preExisting 守卫）
4. **触发条件**：仅当未来某测试用 singlehold 派发一个夹具中不存在的新 cron、且同时存在另一活跃写者时，启动期覆写竞态（即原 P2-1 第一重）才会复活
5. **预期 vs 实际**：预期=全部 crons.json 写者经注册表锁（cronTools.ts:191 注释明示「全部 crons.json 写者必须经此函数」）；实际=测试 worker 的夹具写入绕锁
6. **影响范围**：当前 A1/B1/C1 流程中 preExisting 恒为 true，writeCrons 不可达；DUP 的 writeCrons 在单进程独占期调用。**当前无活跃竞态**，纯未来 footgun
7. **源码证据**：worker.ts:36 `fs.writeFileSync(path.join(ws, '.nexus', 'crons.json'), ...)` 无锁
8. **复现/验证**：静态分析；当前套件中无可达路径
9. **判断依据**：审查者补充推断（③层），生产注释 :191 的写者契约（②层技术必要条件针对生产代码，测试夹具是否须遵守属加固判断）

### P3-2（边界披露，非阻断）55s 屏蔽窗口依赖 worker A 及时启动

1. **标题**：B 屏蔽的有效期=夹具写入后 55s（生产去重常量），极端负载下可能过期
2. **严重度**：P3
3. **位置**：`D:\nexus\tests\cronTriggerB2.test.ts:108-113`（设屏蔽）；`src/main/agent/tools/cronTools.ts:384`（55s 常量）
4. **触发条件**：机器极端负载导致 worker A 从 spawn 到 checkAndFire 快照加载（cronTools.ts:379）超过 55s——实测正常启动约数十 ms，远离边界 3 个数量级
5. **预期 vs 实际**：屏蔽过期则 A 的 pass 可能跨取 B 锁 → B `SINGLE_NOT_FIRED` → readyB 永不出现 → waitFile 60s 超时
6. **影响范围**：失败方向为**可见失败，非假阳性**（与原 P2-1 相同的安全失败方向）
7. **源码证据**：test.ts:117 注释「整轮不会再触碰 B 锁」的前提即 55s 窗内快照加载
8. **复现/验证**：静态推断+实测（6 次复跑启动耗时均在毫秒级）——标注：静态推断，置信度高
9. **判断依据**：审查者补充推断（③层）

## 待验证事项

- 无阻断级待验证。实施方「A1 定向 15/15」无法逐次复算，我以 6 次独立复跑（6/6 全过）+ 两重竞争的结构性消除分析替代证实——旧失败模式（写竞争、跨取锁）在现结构下均不可达，复跑证实无新失败模式出现。
- 「生产代码零修改」以 mtime 归属佐证（mtime 无法证明会话边界）：生产文件最晚 mtime 11-05 18:55:38（cronTools.ts），P2-1 测试文件 11-05 23:44（worker）/ 11-06 02:06（test.ts），时序一致，置信度中高。

## 任务书 §六 五项输出

**① 两重竞争是否均已消除：是，均有调用链级证据。**
- 第一重（覆写 crons.json）：父进程单次预写（test.ts:107）+ singlehold preExisting 跳过（worker.ts:89-91）→ A1 全程两个 worker 均不写注册表，写竞争结构性不可达。
- 第二重（pass 跨取对方锁）：B 预置 `lastFiredAt` 经 updateCrons 写入（test.ts:108-113，真实注册表锁路径）；worker A 的 checkAndFire 在 :379 加载快照，:384 的 55s 判定读取**快照值**——父进程清屏蔽（test.ts:121-127）只可能发生在 readyA 之后，即 A 快照加载之后，故清屏蔽对 A 的 in-flight pass 免疫；清屏蔽与 A 的记账 RMW 在注册表锁上串行化（updateCrons 锁内 fresh 重读合并，无丢失更新），锁忙有界重试 10s、失败显式断言（test.ts:129）；B 串行派发于 cleared===true 之后，其 pass 对 A 的跳过由去重（A 记账成功时）或 holder-alive（A 记账撞锁失败时）双重防线保证——我实测的一轮恰好走到 holder-alive 路径（终盘 crons.json 中 A 无 lastFiredAt、B 有，即 A 记账让位于父进程清屏蔽），证明该防线真实生效。清屏蔽与调度之间无可达竞争窗口。

**② 原测试目标是否完整保留：是。** 串行化仅在**派发层**，持锁层仍并发：readyB→relA 窗口内两个独立 OS 进程同时持有 A/B 两把锁（test.ts:134-135 同时 NOTEMPTY 断言），A 释放后 B 仍持（:139-140），B 释放至 GONE（:144）。readyA/readyB 由各自 worker 进程在受理回调内写入（worker.ts:93）、relA/relB 由 worker 释放后写入（worker.ts:99）——「两个独立进程各经生产 checkAndFire 受理并并发持有不同 cron 触发锁、互不阻塞」的原目标未削弱。

**③ 独立复核实际执行的命令与结果：**
| 命令 | 我的实测 |
|---|---|
| `bun test tests/cronTriggerB2.test.ts -t "A1"` ×6 | 6/6 pass / 0 fail（单次 111-182ms） |
| 运行后工件检查 `tests/.tmp/p1b-b2/a1/` | readyA/readyB/goA/goB/relA/relB 全部落盘 + crons.json 终态自洽——证实完整链路真实执行，非跳过/短路 |
| `npx tsc --noEmit -p tsconfig.node.json` | exit 0，0 错误 |
| `git status --short -uall \| wc -l` | 189 行（与报告 §9 一致）；HEAD/branch 未变 |
| 生产文件 mtime（cronTools/cronRuns/entry/pidLockDir） | 均早于 P2-1 测试文件，本轮生产零改动属实 |
| 全子集 13 文件 ×2 | 按任务书未重跑；采信以实施报告 §6/§13 记录为准（其内部自洽，B1 两轮同模式失败如实记录） |

**④ B1 和 cronRuns 的独立风险状态：**
- **B1**：维持「已知未通过」，未改写 PASS——实施报告 §12/§13 如实保留（两轮全子集均败于 ready2 屏障超时 60.1s，与「RECOVER_DEAD 之后接管链未完成」一致，直接原因仍未查明）。P2-1 的 singlehold preExisting 改动对 B1 无语义影响（夹具本就含目标 cron，仅跳过冗余覆写），B1 失败与 P2-1 无关。风险状态：Batch 2 测试环境内未解，已登记重新调查触发条件（§12）。
- **cronRuns.test.ts:69**：确属既有 flake，非 P2-1 修复失败——我独立核实其机制描述属实（cronRuns.ts:92 按 startedAt 字符串降序稳定排序保留前 100，同毫秒并列组跨截断边界时 runIds[0] 存活、组尾被裁；夹具 103 条快速创建可产生毫秒并列）。报告 §13 的 P3 级顺延处置待用户裁定，隔离正确。

**⑤ Batch 2 是否满足有限条件收尾要求：满足。** 核心目标（B2-C 宿主等价生命周期、B2-A 跨进程双 cron 并发）证据真实可复核；唯一未通过项 B1 的状态、失败点定位、重新调查触发条件均如实保留，未被改写；cronRuns flake 作为新观测既有项隔离登记；未宣布 Phase 1B 完成、未进入 Batch 3、生产代码零改动——与有限条件收尾要求逐项相符。

## 结论

**PASS**

理由：P2-1 两重竞争（注册表覆写竞态、checkAndFire 单 pass 跨取对方锁）均已消除且有调用链级与复跑级证据（6/6 独立复跑 + 工件核验 + typecheck 0 错误 + 生产零改动 mtime 核实）；原测试目标（双进程并发持锁互不阻塞）与业务断言链完整保留，串行化仅限派发层；仅存两条 P3 级加固/边界披露，失败方向均为可见失败非假阳性；B1 与 cronRuns 已知问题隔离如实。PASS 五项条件逐项满足。
