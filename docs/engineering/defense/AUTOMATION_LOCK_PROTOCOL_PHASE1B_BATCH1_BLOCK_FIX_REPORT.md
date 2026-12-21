# Phase 1B Batch 1 BLOCK 修复报告（BLOCK-1 / P2-1 / P2-2，2026-11-05）

> 对象：`AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH1_INDEPENDENT_REVIEW.md`（BLOCK）的三项整改。**未实施 Phase 1B Batch 2、未动触发锁生产语义/Phase 0 原语/Phase 1A 注册表锁/A7/B2、未 commit/push、不自行宣布 Batch 1 PASS。**

## 1. 开工 Git 基线

branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、porcelain `-uall` 149 行（与独立审查收工基线一致，无无法归属的变化）。独立审查报告、实施报告、F2 worker、cronFireLock.test.ts 三方对照完成，源码与审查记录一致。

## 2. BLOCK-1 修复：F2 终态断言改查真实触发锁

- **根因**：worker `freshdedup` 模式的 LOCKEMPTY 检查读 `ws/.nexus/crons.json.lock`（注册表锁路径），断言时该目录已被父进程释放删除 → readdirSync ENOENT → catch → true 恒真；触发锁真实路径 `cron-<cronId 净化>.fire.lock`（cronTools.ts cronLockFile）从未被检查。
- **修复**：worker freshdedup 增加 `arg3=cronId`（spawnWorker2 同步传参），按生产 `cronLockFile` 同款净化规则构造 `cron-<safe>.fire.lock`，终态改为 **tri-state**：目录不存在=`GONE`（已释放）、存在=`EMPTY|NOTEMPTY`（未完全释放）、读取失败=`UNKNOWN`（**不得当成已释放**）。
- **父测试断言**：F2 改断言 `LOCKSTATE GONE`。
- **未修改生产锁协议**：仅测试侧检查路径修正。

## 3. 强制红对照（两组，可重复执行的测试代码留痕）

- **A 正常路径（F2）**：真实触发锁协议全流程（worker 持锁屏障→父补记账→放行→fresh-dedup→finally 释放）→ worker 报告 `LOCKSTATE GONE` → F2 断言通过（终态证据=worker tri-state 输出 + F2 结束后 `tests/.tmp/p1b-b1` 清理）。**实测 PASS**。
- **B 泄漏对照（F2R，新增测试）**：父进程经真实协议 `acquireCronFireLock(ws,'phase1b')` 持锁不释放（活 holder）→ 同一 worker/同一断言链跑 freshdedup → worker 报告 **`LOCKSTATE NOTEMPTY`**（泄漏被捕获，新断言必红）→ 同时断言旧口径（readdirSync `crons.json.lock` catch→true）在相同泄漏态仍报 true（**恒真实证**，旧断言对泄漏失明）→ 父进程释放后清理。**实测 PASS**（红对照以测试代码 `F2R` 固化，非一次性人工实验）。

## 4. P2-1 补齐：E4/E5（孤儿分支锚定，真实触发锁协议）

- **E4**：fixture=crons.json（phase1b 无 lastFiredAt）+ runs.jsonl（status=running、startedAt=now-90s > GAP 60s）→ 真实入口 checkAndFire 走孤儿分支 → 断言：fired=[]（跳过受理）、**crons.json lastFiredAt===孤儿 startedAt**（补记账生效=分支确实执行）、**fire lock 目录不存在**（finally 释放，终态文件系统断言）。
- **E5**：同 fixture + 真实 FS 注入（`.nexus/crons.json.tmp` 预建为目录 → 孤儿记账 saveCrons 写 tmp → **EISDIR**，非 mock）→ 断言：checkAndFire 抛错（异常传播不吞）、**fire lock 目录不存在（token 无泄漏）**、crons.json 无 lastFiredAt（原数据未破坏）、注入目录清理。
- 证据类型：**故障注入等价覆盖**（真实文件系统对象 EISDIR/目录注入，非 mock 返回值）+ 终态文件系统断言。

## 5. 回归结果（本轮实际执行）

| 命令 | 结果 |
|---|---|
| `bun test tests/cronFireLock.test.ts` | **8/8 PASS**（F1/F2/F2R/F3/F5/E4/E5/F6——含泄漏态红对照） |
| cron 全子集 11 文件（Phase 1A 注册表锁 + B1 + A7 + 防御回归 + 门控集成） | **116 tests 0 fail**（4 skip=既有门控 pin，未弱化） |
| typecheck tsconfig.node.json | 0 错误 |

未执行（如实声明）：Phase 0 原语矩阵（本轮未改原语模块，既有 H1 后证据保留于 `results/` 与备份目录）、Bun 全量、Vitest、Playwright、build、node/electron 原语回归。

## 6. 实际文件变化及归属（F-1 修正：逐文件完整清单，依据=git status -uall 现状 + mtime 分桶实测）

**BLOCK 修复轮新增/修改共 8 项（本小节 7 项 + 「附」小节 1 项，mtime 19:40:29-20:03:03）**：

| 文件路径 | 当前存在 | 首次出现证据 | 所属阶段 | 归属 | 依据 |
|---|---|---|---|---|---|
| tests/cronRegistryLockWorker.ts（修改） | 是 | mtime 19:59:15（批窗口内） | BLOCK 修复轮 | 本轮（实施方） | freshdedup tri-state 修复+头清单同步 |
| tests/cronFireLock.test.ts（修改） | 是 | mtime 20:00:02（批窗口内） | BLOCK 修复轮 | 本轮（实施方） | F2 断言改 GONE+F2R/E4/E5 新增+seed 直写化 |
| docs/.../PHASE1B_BATCH1_BLOCK_FIX_REPORT.md | 是 | mtime 20:02:20 | BLOCK 修复轮 | 本轮（实施方） | 修复报告本体 |
| tests/lockproto/.build/patchB1FIX.mjs | 是 | mtime 19:46:40 | BLOCK 修复轮 | 本轮（实施方） | worker+测试首版补丁 |
| tests/lockproto/.build/patchB1FIX2.mjs | 是 | mtime 19:59:06 | BLOCK 修复轮 | 本轮（实施方） | worker LOCKSTATE+测试文件 F2/E4/E5 补丁 |
| tests/lockproto/.build/patchB1FIX3.mjs | 是 | mtime 20:00:58 | BLOCK 修复轮 | 本轮（实施方） | 报告 §3 补丁 |
| tests/lockproto/.build/patchB1FIX4.mjs | 是 | mtime 20:01:34 | BLOCK 修复轮 | 本轮（实施方） | 报告 §1/§10 补丁 |

**附：审查窗口内其余文件（初版报告漏记，F-1 更正补记；含 19:40:29 的独立审查报告代存）**：

| 文件路径 | 当前存在 | 首次出现证据 | 所属阶段 | 归属 | 依据 |
|---|---|---|---|---|---|
| tests/lockproto/.build/patchdbg.mjs | 是 | mtime 19:55:26 | BLOCK 修复轮 | 本轮（实施方） | 临时诊断插桩脚本（最终 worker 已移除插桩，脚本本体留存未删——按「不删除文件」纪律保留） |
| docs/.../PHASE1B_BATCH1_INDEPENDENT_REVIEW.md | 是 | mtime 19:40:29 | 独立审查轮 | Reviewer 产出、调度方代存 | 定向审查报告 |

**仓库外写入（无仓库影响，如实披露）**：patchmem10.mjs（19:41:11，审查代存后记忆更新——**作者归属：调度方记忆动作，无法确证为实施方**）、patchmem11.mjs（20:03:03，修复报告记忆更新，实施方）。%TEMP%/p1b_redcheck（Reviewer 红对照，已自清理）。

## 7. 实施报告修订（P2-2）

`PHASE1B_BATCH1_REPORT.md`：§3 补 `tests/cronRegistryLockWorker.ts`（BLOCK-1 所在文件）+ 文件头模式清单同步说明；§1/§10 Git 记账按实际更正（Batch 1 落盘 148、审查时 149，初版误记 143）并加 BLOCK 修复轮指针；F2 旧断言错误与新断言路径、红对照结果、E4/E5 方法已补记入 BLOCK_FIX 报告（本文件）§2-§4，并交叉引用。

## 8. 遗留项（审查提出、本轮不处理，未解决）

P3-1 记账时序（本报告 §9 已按实际列明）、P3-2 cronTools.ts:153 过期注释与 B1 三函数退役、P3-3 tests/ 无 tsconfig 覆盖、P3-4 M-3 偏离未声明、P3-5 屏障 env 生产可达性与测试卫生、G-1~G-4/F-4 counted/F-5 REDESIGN 正文漂移/N-1/N-2——**均未解决，列入 Phase 1B 接口评审/Batch 2 顺带清单**。

## 9. 最终 Git 状态（F-1 修正）

branch/HEAD 未变、0 staged。porcelain `-uall` 记账更正：本报告落盘时实际 **156 行**（初版误记 151——少记 patchdbg.mjs/patchB1FIX3.mjs/patchB1FIX4.mjs/patchmem10.mjs 等同窗口文件），定向复审**会话内** **158 行**（构成=落盘 156 + patchmem11.mjs + BLOCK_FIX_REVIEW 代存，不含复审报告自身；口径重算见 FINAL_LEDGER_CORRECTION_REPORT §②）。逐文件归属见 §6 完整清单；±1 残差（149 快照是否含审查报告自身）无快照不可考、不影响代码，标记为**存疑但无仓库影响**。

**BLOCK-1：已关闭（红对照双向实证）。P2-1：已关闭（E4/E5 锚定落地）。P2-2：已关闭（报告修订）。停止，等待独立 Pre-PR Reviewer 复审；不进入 Batch 2。**
