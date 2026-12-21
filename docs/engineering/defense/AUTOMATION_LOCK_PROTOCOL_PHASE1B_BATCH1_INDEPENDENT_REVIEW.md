# Phase 1B Batch 1 独立 Pre-PR 审查报告（2026-11-05）

> 落盘说明：本文件由调度方（主会话）原样保存自 Pre-PR Reviewer 独立审查的最终输出，内容未作任何改动（审查者按只读纪律未落盘）。全文原样保存自审查者最终回复。

- 审查人：独立 Pre-PR Reviewer（未参与实施与开发）
- 审查方式：静态逐行 + 全仓 grep 调用链 + 实测复跑（F 测试 5/5、cron 子集 14 文件、typecheck:node）+ %TEMP% 红对照实验；全程零仓库 tracked 写入、零 git 变更命令
- **① 最终结论：BLOCK —— 不具备进入 Batch 2 的准入条件**（BLOCK-1：本批核心修复的锚定测试 F2 终态断言打在错误的锁路径上，经红对照实验证明无法检出其声称修复的 fresh-dedup 泄漏；生产代码本身经静态与实测初核表现正确，缺陷在测试侧，但准入按协议阻塞）

## 变更概述

本轮待审改动（自 diff 与源码独立读出，不采信实施方表述）：`cronTools.ts` 触发锁包装由 B1 布尔协议切换为 Phase 0 v2.1 令牌协议（与注册表锁共用同一 `registryLockEngine` 实例）、`checkAndFire` 重排为 ownership 标志 + try/finally 结构（修复 fresh-dedup/孤儿分支两处 B1 泄漏出口）、`cronRunnerCallback` 契约第 4 参 `token: LockToken` 必填、`entry.ts` cronRegister 经移交 token 在 done.then/catch 终态释放、新增 `tests/cronFireLock.test.ts`（F1/F2/F3/F5/F6 五测）、三个既有测试文件的 token API 适配。原语 `pidLockDir.ts` 零改动。

## 审查范围

- **基线**：HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`（分支 `feat/artifact-market`），实测核实一致，无歧义。PR 候选=整个工作区未提交堆叠；Batch 1 改动面经 mtime + 内容双重归属。
- **变更风险评级：高**——触及核心调度路径的锁所有权语义、跨模块契约（callback 第 4 参）、既有行为重写（B1 协议退役）。
- 执行深度：关键调用链全读（cronTools.ts 590 行、entry.ts cronRegister 段、pidLockDir.ts 引擎 API 与 RL0-RL4、全部 cron 测试与两个 worker）。

## ② 实际审查基线（开工=收工）

| 项 | 实测 |
|---|---|
| branch | feat/artifact-market |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 |
| staged | 0 |
| porcelain -uall | **149 行**（实施报告记 143，见 P3-1） |
| stash | 0 |

## ③ 实施报告声明 vs 源码核验对照表

| 报告声明 | 核验结果 |
|---|---|
| branch/HEAD 未变、staged 0 | 属实（实测一致） |
| porcelain 143 行（开工=收工） | **不属实**：实际 148（报告落盘时）→149（patchmem9.mjs 晚于报告）；见 P3-1 |
| M-1 共用 `registryLockEngine` 单实例 | 属实（cronTools.ts:159/231/242） |
| M-2 第 4 参 token 必填、entry 收窄必填、无 any/默认值绕过 | 属实（cronTools.ts:57/61-64）；生产侧受 tsconfig.node 编译器强制；tests/ 不被任何 tsconfig 覆盖，测试迁移系人工完成（见 P3-3） |
| M-3 防御出口保留并释放 token | 属实（entry.ts:115-119）；与设计评审推荐值 (a) 删除不一致（行为上更安全，见 P3-4） |
| M-4 全仓旧 `(ws, cronId)` 释放接口零残留 | 属实：生产 release 四处全部 token 版；旧 B1 函数零调用点。但旧 B1 协议函数本体未按设计「退役删除」（P3-2） |
| M-5 env 门控屏障生产零行为差异 | 属实（cronTools.ts:393-400）；采用 env 方案而非设计推荐 hooks 参数——§8.1 两者皆可，已披露 |
| F1-F5 5/5 PASS（bun） | 属实（独立复跑 5 pass/0 fail） |
| cron 子集 121 tests / 0 fail / 4 skip | 方向属实但不可精确复算：本审查 14 文件超集=143 tests/139 pass/4 skip/0 fail；报告的「11 文件」清单未给出（见待验证事项 3） |
| typecheck tsconfig.node 0 错误 | 属实（复跑 exit 0）；不含 tests/ |
| Phase 0 原语零改动 | 属实：pidLockDir.ts mtime 17:05:07，`results/` 未被触碰 |
| 修改文件表（§3 六项） | **遗漏 `tests/cronRegistryLockWorker.ts`**（freshdedup 模式为本批新增，文件头模式清单未同步）——见 P2-2 |

## ④ Token 所有权与生命周期审查（A 项）

逐项核验，全部通过：

1. **同一实例**：`acquireCronFireLock`（cronTools.ts:230-232）与 `acquireCronRegistryLock`（:241-243）均调 `registryLockEngine`——M-1 成立。
2. **获取失败绝不进入临界区**：:388 `if (!t.ok) continue` 位于 try 之外，无任何副作用先行。
3. **Token 绑定真实锁所有权而非 boolean**：`LockToken = {lockPath, uuid, createdAt, state}`（pidLockDir.ts:77-83），mintToken 仅由 acquire 成功路径创建（:587）；无 boolean 通道。
4. **local/handed-off 转换完整**：:390 进入 try 前置 'local'；:432 'handed-off' 在回调成功返回之后、记账 updateCrons（:433）之前，其间纯赋值无可抛代码——移交无缝隙。
5. **移交后原调用方彻底停止消费**：:442 finally 仅在 `ownership === 'local'` 时释放；F6 与 cronB1Reliability:305-329 实测锚定。
6. **宿主唯一最终释放责任**：entry.ts 仅在 `await submitCronRun` 成功后登记 done.then/catch 消费闭包（:121→:122/:133）；:146 rethrow 路径不登记，由 checkAndFire finally 兜底。
7. **done 正常/异常/重复通知无双重释放**：promise 恰一次 settle → then/catch 互斥恰一执行；RL1 同步状态机 consumed→noop（pidLockDir.ts:645-646）兜底；E13 顺序正确（:124 释放先于 ：126-129 可抛 failStreak 记账）。
8. **旧 Token 无法释放新 owner**：RL2 盘面 uuid 复读（pidLockDir.ts:649-671）→ noop-mismatch；F5 锚定 consumed 变体。
9. **无异常路径绕过 finally**：穷举 acquire 与 try 入口之间（:388-:391）无可抛代码；try 内屏障 writeFileSync 抛错、loadRuns 抛错、fresh-dedup continue、孤儿 continue、孤儿 updateCrons 抛错、callback 抛错——全部落入 try/finally 收口。回调引用被置 null（stopCronRunner 竞态）时 TypeError 被 ：426 捕获 → accepted=false → finally 释放，无泄漏。
10. **手动触发路径（cron.runNow）不持触发锁**——现状不变，属披露范围（设计 §9.2-6）。

## ⑤ 15 行出口表逐项审查结果（B 项）

独立枚举与设计评审 §3 的 15 行逐一对照（行号为现行源码）：

| # | 出口 | 代码收口 | 测试锚定 |
|---|---|---|---|
| E1 | acquire 失败 continue（cronTools.ts:387-388） | ✔ | ✔ cronMultiInstance:68-95、cronB1Reliability:178-199 |
| E2 | 55s 去重 continue（:384，acquire 前） | ✔ | ✔ 多个既有用例 |
| E3 | fresh-dedup continue（:404，finally 释放） | ✔ **代码已修复** | **✗ 锚定失效——BLOCK-1**（F2 断言错路径，红对照证实 vacuous） |
| E4 | 孤儿分支正常 continue（:416，finally 释放） | ✔ | **✗ 无锁释放断言**（P2-1） |
| E5 | 孤儿记账 updateCrons 抛错（:410，finally 释放） | ✔ | **✗ 无测试**（P2-1） |
| E6 | 受理成功移交（:429-432） | ✔ | ✔ F1 + cronB1Reliability:305-329 |
| E7 | 受理失败 finally 释放（:426-428） | ✔ | ✔ F3 + cronB1Reliability:107-131 |
| E8 | 移交后记账抛错（:433，异常上抛、宿主持有） | ✔ | ✔ F6（真实 EISDIR 注入） |
| E9 | done.then 终态释放（entry.ts:122-132，:124） | ✔ | 真实链路 Batch 2（已披露）；worker 'release' 模式等价锚定 reliability:201-222 |
| E10 | done.catch 释放（entry.ts:133-136，:135） | ✔ | Batch 2（已披露；T5 弱锚定已声明） |
| E11 | 受理失败 rethrow → checkAndFire finally（entry.ts:146） | ✔ | 调度层等价；真实链路 Batch 2 |
| E12 | `!entry` 防御出口（entry.ts:115-119） | ✔ **释放责任落实**（先释放后 return；checkAndFire 侧 handed-off，恰一次释放）；不可达死代码 | 无（不可达；M-3 偏离见 P3-4） |
| E13 | done.then 内释放先于可抛记账 | ✔（:124→:126 顺序正确） | 无直接断言（并入 P2-1 口径） |
| E14 | 进程死亡 → token 同灭、RECOVER_DEAD 接管 | ✔（原语，Phase 0 证据保护） | ✔ reliability:178-199 |
| E15 | stopCronRunner / setWorkspace 重挂（entry.ts:655/:523） | ✔ 结构性自洽 | 结构性无义务（设计既定） |

**结论**：出口表代码面完整、无未覆盖的隐含 return/continue/throw；生产调用路径无表外出口（全仓 grep 确认 `acquireCronFireLock` 生产调用仅 ：387 一处）。但报告 §5 的「15 行全绿」中，E3 的「F2 锚定」与 E4/E5 的「收口」声明在测试证据面不成立（BLOCK-1/P2-1）。

## ⑥ callback 契约与全仓调用点清单（C 项）

**生产（全部迁移，无旁路）**：
- 注册（唯一）：`src/main/host/entry.ts:114`（cronRegister），接线于 entry.ts:466（init）与 ：523（cron.setWorkspace 重挂）
- 调用（唯一）：`src/main/agent/tools/cronTools.ts:424`，四参含 `t.token`

**测试**（bun 不做类型检查；≤3 参回调按 TS 少参兼容规则合法）：
- 捕获 token：cronFireLock.test.ts:64/111/126、cronB1InstanceWorker.ts:46、cronB1Reliability.test.ts:312、cronRegistryLockWorker.ts:94
- 不消费 token（≤3 参）：cronB1Reliability:55/66/88/111/141/157/191/210、cronMultiInstance:75/90/102/124、readFirstAndCron:146/173、automationDefenseRegression:151/171/193/220、tests/dom/cronIntegration.domtest.ts:113
- e2e/cron-gate.e2e.spec.ts：种子任务 paused，无注册点

**旧协议旁路核查**：`acquirePidLockDir`（cronTools.ts:263）/`takeoverPidLockDir`（:295）/`releasePidLockDir`（:315）全仓**零调用点**（仅定义与历史 `.build/patch*.mjs` 脚本文本引用）——fire 锁路径无任何绕过 token 的按路径释放。类型层无 any/可选/默认值绕过（cronTools.ts:57/63）。

## ⑦ F1-F6 测试真实性与覆盖评价（D 项）

| 测试 | 真实入口/真实 FS/真进程 | 终态断言 | 判定 |
|---|---|---|---|
| F1 | checkAndFire 真模块、真实 FS | holder uuid===token uuid、经 token 释放后目录空、可再取 | ✔ 有效 |
| F2 | **跨进程成立**（独立 worker 进程设 env，父进程经注册表锁补记账后放行） | `LOCKEMPTY` **打在注册表锁路径**（worker :96 读 `crons.json.lock`，而触发锁为 `cron-phase1b.fire.lock`，cronTools.ts:214-217）；终态时该目录不存在 → ENOENT→catch→true **恒真** | **✗ BLOCK-1** |
| F3 | 真实同步抛错 | fired 语义 + 目录空 | ✔ 有效 |
| F5 | 真实 token 迟到二次释放 | RL1 consumed 后新 owner holder uuid 字节不变 | ✔ 有效 |
| F6 | 真实 FS 注入（`crons.json.tmp` 预建目录 → EISDIR，非 mock） | 异常上抛 + 移交态保持 + 宿主释放后目录空 | ✔ 有效 |

**BLOCK-1 红对照实证**（%TEMP% 自建工作区，复刻 F2 全流程但保持触发锁不释放）：worker 输出 `FIRED [] LOCKEMPTY true` 且 `cron-phase1b.fire.lock` 目录**存在**——即 F2 通过的同时泄漏可以存在。另经真实 F2 复跑后磁盘检查：修复本身实际生效（fire lock 目录已不在），即这是**测试证明力缺陷而非生产行为缺陷**。env 门控核实：env 仅在 worker 子进程内设置，父测试进程从不设置，无并行串扰；未设 env 时生产行为与原逻辑一致（屏障整块跳过）。临时目录均处 gitignored `tests/.tmp/`。

## ⑧ Phase 0/1A/B1/A7 回归情况（E 项）

- **Phase 0 原语**：pidLockDir.ts mtime 17:05:07 零改动；`tests/lockproto/results/*.json` 未触碰。
- **Phase 1A 注册表锁**：cronRegistryLock.test.ts 全绿；registry 包装段（cronTools.ts:159-248）语义一致。
- **A7/B2 锚**：automationDefenseRegression、automationReadonlyGate、automationRunLimits、cronB1 全系全绿。
- **4 个 skip**：均为门控 pin（AUTO-003/AUTO-007 等既有过渡期 pin），非本轮弱化。
- **typecheck:node**：复跑 0 错误；web 未跑（如实）。
- **Vitest / Playwright / build**：均未执行——维持未验证状态（双方均已披露）。

## 问题清单

**BLOCK-1：F2 终态断言打在错误锁路径，无法证明其声称锚定的 fresh-dedup 泄漏修复**
1. 标题：F2 的 LOCKEMPTY 断言检查注册表锁目录，对触发锁泄漏恒真
2. 严重度：**BLOCK**（「核心测试无法证明声称行为」）
3. 位置：`tests/cronRegistryLockWorker.ts:96`（freshdedup 模式）；断言消费于 `tests/cronFireLock.test.ts:93`
4. 触发条件：运行 F2；或在触发锁泄漏态下运行 F2
5. 预期 vs 实际：预期=断言「fresh-dedup 出口后触发锁目录已释放」；实际=worker 读 `ws/.nexus/crons.json.lock`（注册表锁，父进程早已释放且目录已删，readdirSync ENOENT → catch → true），触发锁真实路径 `ws/.nexus/cron-phase1b.fire.lock`（cronTools.ts:214-217）从未被检查——泄漏存在时该断言同样为 true
6. 影响：本批头号修复（B1 :359/E3 泄漏）无有效回归防线；未来重构删掉 finally 释放时 F2 仍绿
7. 源码证据：worker :96 `fs.readdirSync(path.join(ws, '.nexus', 'crons.json.lock'))`（catch 返回 true）；测试 ：93 `expect(r.out).toContain('LOCKEMPTY true')`
8. 复现/验证：a) 复跑 F2 → 5/5 pass 且 `tests/.tmp/p1b-b1/.nexus` 中 crons.json.lock 与 cron-phase1b.fire.lock 均不存在（断言恒真实证）；b) %TEMP% 红对照：持触发锁不释放的等价流程下 worker 仍输出 `LOCKEMPTY true`、fire lock 目录存在——**RED-PROVEN**
9. 判断依据：需求原文「核心测试无法证明声称行为=BLOCK」+ 调用链事实；修复代码本身经静态+实测核验正确
10. 是否阻塞 Batch 2：**是**。修复方向（供实施方参考，非代改）：worker 改读 `cron-<id>.fire.lock` 或父进程在 `w.done` 后断言 `lockEmpty()`

**P2-1：E4/E5（孤儿分支）与 E13 无测试锚定，设计明言的「1B 补」未兑现**
- 位置：`tests/cronB1Reliability.test.ts:135-149`（孤儿用例仅断言跳过+补记账，不断言触发锁已释放）；孤儿记账抛错场景全仓无测试
- 影响：孤儿分支的锁收口（本轮声称「收口到 finally」）零回归防线
- 阻塞 Batch 2：否（单独不阻塞；与 BLOCK-1 合并构成测试证据面缺口，须在 Batch 2 前或随其补齐）

**P2-2：实施报告修改文件表遗漏 `tests/cronRegistryLockWorker.ts`**
- 位置：GATE_FIX… `PHASE1B_BATCH1_REPORT.md` §3；被遗漏文件 mtime 19:07:33（批窗口内）
- 影响：BLOCK-1 所在文件恰在被遗漏清单中
- 阻塞 Batch 2：单独否（已在本审查中补审；随 BLOCK-1 一并整改）

**P3-1：报告 Git 状态记账失真**——§1/§10 均称 porcelain 143 行；实测报告落盘时 148、现 149（patchmem9.mjs 晚于报告）。

**P3-2：过期注释与死代码**——cronTools.ts:153 仍称触发锁「仍为 B1 协议，Phase 1B 接入」；旧 B1 三函数（:263/:295/:315）设计 §6 计划「退役删除」而保留（零调用点，无运行时风险，属最小改动取舍但应删或注释说明）。

**P3-3：typecheck 声明覆盖面误导**——`tests/`（复数）不被任何 tsconfig include；bun 仅转译不查型。报告 M-2/M-4 的「编译器强制」仅对 src/main 成立，测试迁移实为人工完成（本审查已逐一人工核对无误）。

**P3-4：M-3 偏离设计推荐值未声明**——设计评审推荐删除防御分支（M-3 (a)），实施保留并加释放（行为更安全、报告披露了做法但未披露偏离）。

**P3-5：测试卫生**——F2 结束不清留 ws/barrier 目录；测试编号跳过 F4；`NEXUS_CRON_BARRIER_DIR` 为生产可达钩子（若生产环境误设该变量，每匹配 cron 每 tick 主线程至多阻塞 30s；无锁泄漏风险）。

## 待验证事项

1. Vitest / Playwright / build 全量未执行（双方均未跑）——Batch 2 前若需，另行授权执行。
2. entry.ts done.then/catch 真实链路与 SIGKILL 触发锁恢复——静态核验代码面正确，未实证。
3. 「121 tests/11 文件」的精确清单无法还原；本审查 14 文件超集 143 tests/0 fail/4 skip 与声明方向一致。
4. bun 全量套件（历史 1339）本批未重跑——实施方仅声明 cron 子集，如实。

## ⑩ Batch 2 准入判定

**不具备准入条件。** 进入 Batch 2 前必须：①修复 F2 终态断言指向（BLOCK-1）并复跑转绿，同时以现状对照验证新断言对泄漏态必红（可复用本审查 %TEMP% 红对照方法）；②补齐孤儿分支锁释放断言（E4）与孤儿记账抛错场景（E5，可复刻 F6 的 EISDIR 注入）；③修订实施报告 §3 文件清单（P2-2）与 §1/§10 Git 记账（P3-1）。生产代码面经本审查静态+实测初核正确（token 生命周期、出口收口、契约迁移均无缺陷证据），故整改为测试与报告侧，预期改动小；但在 BLOCK-1 闭环前，E3 修复处于「无锚定」状态，不得作为已验收事实带入 Batch 2。

## ⑪ 审查过程中的文件改动情况

- tracked 文件：零改动；零 git 变更命令；branch/HEAD/staged/stash 开工=收工；porcelain 149→149。
- gitignored 区域写入：复跑测试刷新 `tests\.tmp\p1b-*`；`node_modules\.tmp\*.tsbuildinfo` 被 typecheck 刷新。
- 仓库外写入：`%TEMP%\p1b_redcheck\`（红对照实验脚本与工作区）。
- 未触碰：`tests/lockproto/results/**` 及全部既有证据文件。

---

## 最终回复摘要

**① 最终裁定**：**BLOCK**。

**② 报告文件**：只读纪律不允许落盘，全文见上，请调度方代存至 `D:\nexus\docs\engineering\defense\AUTOMATION_LOCK_PROTOCOL_PHASE1B_BATCH1_INDEPENDENT_REVIEW.md`。

**③ 出口表逐项审查摘要**：15 行出口代码面全部收口、无表外隐含出口；但 E3 的锚定测试 F2 失效（BLOCK-1），E4/E5/E13 无测试锚定（P2-1），E9/E10/E11 真实链路按既定披露归 Batch 2。

**④ 新发现清单**：
- BLOCK-1：F2 的 LOCKEMPTY 断言打在注册表锁路径（cronRegistryLockWorker.ts:96），对触发锁泄漏恒真，红对照实证「测试通过时泄漏可存在」——**阻塞 Batch 2**
- P2-1：孤儿分支锁释放与孤儿记账抛错（E4/E5/E13）无测试锚定——不单独阻塞
- P2-2：实施报告修改文件表遗漏 tests/cronRegistryLockWorker.ts——不单独阻塞
- P3-1/2/3/4/5：Git 记账失真、过期注释与 B1 死代码、typecheck 覆盖面误导（tests/ 无 tsconfig 覆盖）、M-3 偏离未声明、测试卫生——均不阻塞

**⑤ Batch 2 准入**：**不具备**。先闭环 BLOCK-1（修复断言指向并以泄漏态对照验证必红）+ 补 E4/E5 锚定 + 修订报告，方可重审放行。生产代码面本身无已证缺陷。

**⑥ 工作区基线对比**：branch `feat/artifact-market`、HEAD `de84882`、staged 0、stash 0、porcelain -uall 149 行——开工=收工，逐项一致；仅 gitignored 测试工作区与 tsbuildinfo 缓存被复跑刷新，仓库外新增 %TEMP%/p1b_redcheck 红对照工作区，`tests/lockproto/results/**` 零触碰。
