# Phase 1B Batch 1 BLOCK 修复定向复审报告（2026-11-05）

> 落盘说明：本文件由调度方（主会话）原样保存自 Pre-PR Reviewer 定向复审的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。

- 审查人：独立 Pre-PR Reviewer（未参与实施与开发）
- 审查方式：静态逐行 + 全仓 grep 调用链 + 实测复跑（cronFireLock 8 项、11 文件 cron 族、typecheck:node）+ mtime 分桶归属；全程零仓库写入、零 git 变更命令
- 基线：分支 `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、porcelain `-uall` 158 行（开工=收工）

## ① 最终结论

**CONDITIONAL PASS**——核心阻塞（BLOCK-1/P2-1）与 P2-2 原范围全部关闭，仅余两项记账类前置。

## ② 变更概述（自 diff 独立读出）

本轮修复仅动测试与文档：`tests/cronRegistryLockWorker.ts` freshdedup 模式终态由注册表锁路径（`crons.json.lock`，catch→true 恒真）改为按生产 `cronLockFile` 同款净化规则构造的 `cron-<safe>.fire.lock` tri-state 报告（GONE/EMPTY/NOTEMPTY/UNKNOWN）；`tests/cronFireLock.test.ts` F2 断言改 `LOCKSTATE GONE`、新增 F2R 泄漏态红对照与 E4/E5 孤儿分支锚定；两份 defense 报告修订。

## ③ 审查范围与风险评级

- 基线：调度方给定，经实测无歧义。风险评级：**中**（纯测试侧逻辑修复，无生产变更；但涉及跨进程锁协议测试的证据有效性，故从常规深度上浮：关键调用链已读）。
- 已执行域：通用与需求（逐字对照调度方八节要求）+ 测试质量（反例构造：路径漂移、屏障时序、恒真路径、mock 掩盖——全部以真实 FS 排除）。
- 未执行域：安全权限（无权限面变化）、并发可靠（生产并发代码零改动，仅静态核对 barrier/finally 路径）、回归兼容（无生产契约变化，抽样复跑代替）。

## ④ BLOCK-1 逐项核验结果

1. **路径核实**：worker `freshdedup`（tests/cronRegistryLockWorker.ts:98-99）`String(arg3 ?? '').replace(/[^a-zA-Z0-9_-]/g, '_')` + `path.join(ws, '.nexus', 'cron-<safe>.fire.lock')` 与生产 `cronLockFile`（src/main/agent/tools/cronTools.ts:214-216）净化正则、目录结构、命名逐字符一致；测试经 `spawnWorker2` 传 `arg3='phase1b'`，生产 `checkAndFire`（cronTools.ts:387）经 `acquireCronFireLock(ws, cron.id)` 获取同一把锁。非字符串相似，是同一表达式。
2. **tri-state 语义**：初始 `'UNKNOWN'`；仅 `readdirSync` 成功才可能转 EMPTY/NOTEMPTY，仅 `err.code === 'ENOENT'` 才转 GONE（:104）；无 catch 后恒真路径、无读取失败默认释放路径。release 经 engine RL4 `rmdirSync(token.lockPath)`（pidLockDir.ts:725）整目录删除，故 GONE=已释放、泄漏态（holder 存活）=NOTEMPTY，语义正确。父目录误判不成立（路径与生产同构）。
3. **F2R 红对照**：真实协议 `acquireCronFireLock(ws,'phase1b')` 持锁（:115，断言 ok=true）；父进程存活持有 → worker acquire 必败 → `FIRED []`；新断言 `LOCKSTATE NOTEMPTY`（:120）+ 同态旧口径 `oldStyleVacuous===true`（:121-122，恒真实证）。真实文件系统、真实锁协议、非 mock。**F2R 还额外防未来路径漂移**：若 worker 检查路径与生产偏离，泄漏态下 worker 将报 GONE≠NOTEMPTY 而变红——旧 BLOCK-1 失效模式被双向封死。
4. **测试可靠性**：F2 有明确终态断言（GONE）；无时序依赖（waitFile 屏障 + worker 30s 有界 + 测试 30s 超时；屏障超时会走 fire 路径使 `FIRED []` 断言失败，不会假绿）；临时目录全部隔离于 gitignored `tests/.tmp` 且每测先 `rmSync`；`process.env` 在测试文件中零出现（旧版进程内 env 写法无残留，env 仅存在于 worker 子进程内、经 argv 传入）；失败时 `toContain` 会打印 worker 实际输出，诊断充分。旧 `LOCKEMPTY` 断言在两文件中零残留（grep 证实）。

## ⑤ F2 正常绿测与 F2R 泄漏红测证据（审查者复跑）

`bun test tests/cronFireLock.test.ts` → **8 pass / 0 fail**（F1 14ms、F2 73ms、F2R 47ms、F3、F5、E4、E5、F6；F3 的 error 输出为故意注册抛错 runner 的预期日志）。F2 通过证明释放后 worker 报 GONE；F2R 通过证明同一 worker/同一断言链在泄漏态报 NOTEMPTY 且旧口径同态为 true——**红对照双向成立，F2 的 GONE 断言非恒真**。

## ⑥ E4/E5 核验

- **E4**：fixture 无 lastFiredAt + runs.jsonl running/startedAt=now-90s（>GAP 60s）真实进入孤儿分支（cronTools.ts:409-416）；runner 注册为抛错 tripwire，若误入 fire 路径 `fired` 断言必红；`lastFiredAt===startedAt` 证明补记账落盘（分支确实执行）；`lockEmpty()===true` 是对真实 fire lock 目录的 readdirSync 终态读取（泄漏时 holder 存在→length 1→必红），非 release 调用记录。正常/异常两出口均覆盖（E4 正常、E5 异常）。
- **E5**：`crons.json.tmp` 真实预建为目录，注入点与生产 `saveCrons` 的 `tmp = ${file}.tmp`（cronTools.ts:146）精确对应，writeFileSync 对目录必抛 EISDIR（非 mock）；异常经 finally（:442，ownership 仍 local）释放触发锁后冲出 checkAndFire；`lockEmpty()===true` 证明 token 无泄漏；crons.json 无 lastFiredAt 且 phase1b 条目完整（原数据未破坏）；释放经 token uuid 状态机（RL1），无误删他人锁的可能。

## ⑦ P2-2 报告与 Git 变化核对

- 原 P2-2 范围**已关闭**：修订版报告 §3 已补 `tests/cronRegistryLockWorker.ts`（含 tri-state 说明与文件头清单同步）；§1 已加 143→148/149 更正注记；§10 已按实际更正并交叉引用 FIX 报告；初始实施/审查代存/修复轮三层变化已区分。
- 但 **149→158 不能完全逐项解释**，且修复报告自身记账再现同类缺陷（见问题清单 F-1）。mtime 分桶实测：158 = 146（19:40 前）+ 12（修复窗口）；相对上轮收工 149，新增 8 个文件全部可按 mtime 辨识：patchmem10.mjs、patchB1FIX.mjs、patchdbg.mjs、patchB1FIX2.mjs、patchB1FIX3.mjs、patchB1FIX4.mjs、BLOCK_FIX_REPORT.md、patchmem11.mjs。其中 patchdbg.mjs（临时调试插桩）经比对最终 worker 确认**已完全移除、无残留**；patchmem10/11 写仓库外记忆目录、无仓库影响。FIX 报告 §9 声称「151 行、逐项可归属」与其落盘时刻（20:02:20）的真实行数（≥156）不符；§6 仅列「patchB1FIX*.mjs」，漏 patchdbg/patchmem10/11。尚有 ±1 残差（取决于 149 快照是否含审查报告自身，无快照不可考）。

## ⑧ 回归声明核对

| 声明 | 复验结果 |
|---|---|
| cronFireLock 8/8 | ✔ 本人复跑 8 pass / 0 fail |
| typecheck tsconfig.node.json 0 错误 | ✔ 本人复跑通过 |
| cron 全子集 11 文件 116 tests 0 fail 4 skip | **方向成立、数字不可复算**：我方 11 文件 cron 族全跑 = 75 tests / 0 fail / 0 skip；被点名 4 skip 的 cronGateAgentEngine.integration.test.ts 实测仅 2 tests 且无 skip 机制；121→116 与「新增 3 测」算术矛盾（同清单应 124）；11 文件清单自上轮起始终未披露 |
| 生产代码零改动 | ✔（mtime + 补丁脚本内容双重证实） |

## ⑨ 问题清单

**F-1：BLOCK_FIX_REPORT §6/§9 Git 记账不实、三个补丁脚本未归属**
1. 标题：修复报告声称「151 行逐项可归属」，实际其落盘时已 ≥156 行、现 158 行
2. 严重度：P3（无代码/证据影响，纯记账与可追溯性；但属 P2-2 同类第三次复发：143→148/149→151→158）
3. 位置：AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH1_BLOCK_FIX_REPORT.md §6、§9
4. 触发条件：对照 mtime 分桶与报告落盘时间
5. 预期 vs 实际：预期=逐项归属全部新增文件；实际=§9 少记 patchdbg/patchB1FIX3/patchB1FIX4/patchmem10 等至少 4 项，§6 漏 patchdbg.mjs、patchmem10.mjs、patchmem11.mjs
6. 影响：审计链可信度；不影响代码与测试证据（三个漏记脚本均已核实无仓库功能影响）
7. 源码证据：mtime 分桶实测（五个文件早于或仅晚于报告 20 秒）；patchdbg.mjs 内容为 worker 插桩（最终 worker 无该行，已移除）；patchmem10/11 目标路径为仓库外记忆目录
8. 复现：按 mtime 分桶命令重跑
9. 判断依据：调度方 P2-2 核对口径＋审查者实测
10. 是否阻塞 Batch 2：否。修复方向：更正 §6/§9 文件与行数记账，归属全部 8 个新增文件。

**F-2：cron 子集回归声明数字不可复算（沿用上轮待验证事项 3，未解决）**
1. 标题：「11 文件 116 tests 4 skip」无法还原且与前版 121 算术矛盾
2. 严重度：P3（方向已由更广超集证实：cron 族 0 fail、typecheck 0）
3. 位置：BLOCK_FIX_REPORT §5；PHASE1B_BATCH1_REPORT §7（121）
4. 触发条件：按文件名重构 11 文件集合并运行
5. 预期 vs 实际：预期=可复算；实际=75/0/0，4 skip 载体不存在
6. 影响：回归记账精度；直接回归面（8/8+typecheck）已独立复现，不影响本轮结论
7. 证据：逐文件计数合计 75；cronGateAgentEngine.integration.test.ts 全文无 skip/it.if/env 分支
8. 复现：逐文件计数命令
9. 判断依据：调度方 §六核对要求＋技术必要（记账须可复算）
10. 阻塞 Batch 2：否。修复方向：披露 11 文件精确清单与原始输出。

无 P0/P1/P2 级新发现。本轮修复未引入任何生产或测试正确性问题。

## ⑩ 待验证事项

1. 11 文件精确清单与原始运行输出（需实施方披露，消除 121/116 矛盾与 4 skip 去向）。
2. ±1 行残差：149 快照是否含审查报告自身（需上轮收工时的 status 快照，若无可永久存疑、不影响代码）。
3. patchmem10.mjs 的作者归属（实施方或调度方记忆动作）——无论归属何方，均应入账。

## ⑪ 结论与 Batch 2 准入意见

**CONDITIONAL PASS。**

BLOCK-1 已关闭（路径同构 + tri-state 正确 + F2R 双向红对照 + 复跑全绿，并额外封死路径漂移失效模式）；P2-1 已关闭（E4/E5 真实文件系统与 token 终态证据完整）；P2-2 原范围（§3/§1/§10）已关闭。生产代码本轮零改动。但按调度方 P2-2 核对口径，「149→158 逐项解释、补丁脚本全部归属」未达成（F-1），且 11 文件清单仍未披露（F-2）——**两个前置条件**（均为文档/记账更正，不动任何代码、不重跑测试）：① 补正 BLOCK_FIX_REPORT §6/§9 的文件与行数记账，归属全部 8 个新增文件；② 披露 cron 子集 11 文件精确清单与原始输出。完成即可准入 Batch 2（entry.ts done 异步路径多进程锚定、SIGKILL 触发锁恢复、真实入口 E2E）。

---

## 最终回复八项要点

**① 最终裁定：CONDITIONAL PASS**——核心阻塞（BLOCK-1/P2-1）与 P2-2 原范围全部关闭，仅余两项记账类前置。

**② 报告路径**：未落盘（只读纪律），全文见上，请代存 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH1_BLOCK_FIX_REVIEW.md`。

**③ BLOCK-1 摘要**：worker 检查路径与生产 `cronLockFile`（cronTools.ts:214-216）净化规则与目录结构逐字符一致；tri-state 中 UNKNOWN 仅可经非 ENOENT 异常保留、GONE 仅经 ENOENT、release 经 rmdirSync 整目录删除故 GONE=已释放；无恒真路径、无错误父目录误判；F2R 为真实锁协议+真实 FS 的双向红对照，且可防未来路径漂移。

**④ F2/F2R 复跑**：`bun test tests/cronFireLock.test.ts` 本人复跑 8 pass/0 fail（F2 报 GONE、F2R 报 NOTEMPTY+旧口径恒真，双向成立）。

**⑤ E4/E5**：E4 真实进入孤儿分支（fired=[]、lastFiredAt===孤儿 startedAt、真实 fire lock 目录终态不存在）；E5 注入点与 saveCrons tmp 路径精确对应、EISDIR 真实触发、异常传播后 token 经 finally 释放（目录不存在）、原数据完整——均非 mock。

**⑥ 新发现清单**：F-1（P3，FIX 报告 §6/§9 记账不实、3 个补丁脚本未归属、±1 残差——不阻塞，前置条件①）；F-2（P3/待验证，11 文件 116/4skip 不可复算、121→116 算术矛盾——不阻塞，前置条件②）。无 P0/P1/P2。

**⑦ Batch 2 准入意见**：两前置（补正 FIX 报告记账、披露 11 文件清单与原始输出）完成后即可准入；代码与测试侧无阻塞，不要求重跑。

**⑧ 基线对比**：开工与收工逐项一致——branch `feat/artifact-market`、HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`、staged 0、porcelain 158 行、stash 0；本轮仅刷新 gitignored `tests/.tmp`，零仓库写入、零 git 变更命令。
