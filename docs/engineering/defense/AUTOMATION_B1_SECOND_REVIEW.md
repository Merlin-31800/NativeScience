# Automation B1 修复批 第二轮独立审查报告（2026-11-04）

> 独立 Pre-PR Reviewer 执行。一切结论以当前源码、git diff、测试代码与可复现执行证据为准；开发方修复报告（AUTOMATION_B1_FIX_REPORT.md）与上轮审查报告仅作待核对主张输入。

## 1. 审查基线

- 分支 `feat/artifact-market`，HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`（与上轮审查基线一致，未前进）。
- 工作区：`git status --porcelain` 共 37 行（19 modified + 18 untracked），无 staged。B1 相关改动全部处于未提交状态：`src/main/agent/tools/cronTools.ts`、`src/main/agent/tools/cronRuns.ts`、`src/main/host/entry.ts`、`src/main/index.ts`、`tests/cronB1Reliability.test.ts`（新增）、`tests/cronB1InstanceWorker.ts`（新增）、`tests/cronB1RegistryWorker.ts`（新增）、`tests/cronMultiInstance.test.ts`、`tests/automationDefenseRegression.test.ts`（新增）、`tests/cronGateAgentEngine.integration.test.ts`（新增）及 `docs/engineering/` 整目录。
- 非混入对象（如实记录，不属于本轮审查对象）：渲染层 7 文件、`tests/mailer.test.ts`、`package.json`/`package-lock.json`（@playwright/test）、`e2e/` 基建、`ui-reference/`、根目录脚本/pptx/`permission-check.txt` 等。
- 审查结束时复核：37 行 status 与开工一致，HEAD 未变，审查者未改动/新增/删除任何仓库文件（竞态实验脚本与产物全部位于 OS 临时目录 `%TEMP%/b1-review-race`）。
- 注：修复报告称开工「36 status 行」，实测 37（19+18），差异 1 行，不影响结论。

## 2. 总体结论

**BLOCK**。

理由：修复批的核心交付之一——锁接管协议的单持性证明——经独立交错分析判定**不成立**（见 §5）。`takeoverPidLockDir` 的 rmSync 不复验删除对象、归属校验自指、进入临界区前无再验证，存在可静态证明的双持交错；该协议同时是注册表写锁（crons.json 数据一致性）与跨实例触发锁（同任务不并发执行）的共同基础。修复批的其余交付（触发锁移交、holderless 自愈、记账日志、受理失败计数、测试夹具）经核实**真实且基本正确**，但不能在接管协议破损的前提下交付互斥保证。B1 是后续 B2/B3 的并发基座，基座不成立不得进入 B2。

风险评级：**高**（调度核心语义 + 跨进程持久化写入 + 并发锁协议 + 无人值守路径）。加载检查域：通用与需求、并发可靠、回归兼容、安全权限、测试质量，均全程执行。

## 3. 上轮 8 项问题逐项复核

| # | 上轮问题 | 结论 | 当前源码证据 | 测试证据 | 残留/回归 |
|---|---|---|---|---|---|
| 1 | P1 跨实例防重回退 | **主体已修** | cronTools.ts:383-391 受理成功不再释放触发锁；entry.ts:118-132 done.then（resolve+reject 双路径）收割释放；cronTools.ts:392-395 受理失败就地释放 | cronB1Reliability.test.ts:178-199 真双进程（worker spawn，hold 模式锁存续拦 B，kill 后 B 接管）；:201-222 终态释放后可再受理+不同 cronId 独立 | 防重保证建立在接管协议上，被本报告 §5 的 P1-1 部分架空（崩溃+并发接管场景）；run 挂死锁持至进程重启（已披露）；runNow 不经锁（已披露，见 §7） |
| 2 | P2 接管双持竞态 | **未真正修复** | cronTools.ts:263-281 takeoverPidLockDir：rmSync 前不复验 holder、校验自指、CS 入口前无再验证；:231-236 fast path 写 holder 后无校验直接 return true | cronB1Reliability.test.ts:238-272 takerace×5 轮——断言不足（见 §8-F.8），对「双方都 exit 0」静默通过；marker 检测器自身有 check-then-write 盲窗 | **升级为本报告 P1-1** |
| 3 | P2 holderless 永久死锁 | **已修** | cronTools.ts:220 HOLDER_RECOVER_MS=5s；:250-258 缺失/不可读→mtime 判龄→超时恢复接管；isFreshLock 死代码已删（grep 0 命中） | cronB1Reliability.test.ts:274-299（<5s fail-safe / utimes 回拨恢复 / 不可读恢复）全绿 | 恢复路径继承 P1-1 竞态；「创建者挂起>5s 被误恢复」时双持（修复报告对此场景的论证不实，见 §5-IH-2）；FAT/exFAT mtime 2s 粒度为理论残留 |
| 4 | P3 记账失败静默 | **已修（自动路径）** | cronTools.ts:391 记账 undefined → console.error（含 cronId） | cronB1Reliability.test.ts:301-321 锁忙不抛错、受理成功、锁已移交（实测输出可见该日志） | 测试未断言日志存在性；**runNow 手动路径记账失败仍静默**（entry.ts:501-505 返回值忽略无日志，P3-C） |
| 5 | P3 done.then 无 catch | **已修（该半边）** | entry.ts:118-128 resolve 路径全包 try/catch（logger.error 含 cronId，释放先于计数）；:129-131 reject 第二参数处理+释放 | 无直接测试（真实 entry.ts cronRegister 链路无测试覆盖；worker 的 release 模式是「等价动作模拟」非真实代码） | recordFailureStreak 注册表锁忙仍返回 `{0,false}` 无日志（cronRuns.ts:157）——失败计数静默丢失面残留，上轮该问题的另一半未修（修复报告未声称修） |
| 6 | P3 受理失败不计数 | **已实现** | entry.ts:133-143 catch → recordFailureStreak(false)+rethrow；409-busy 语义正确（submit/submitOnce 均 async，拒绝走 accepted promise → done 内 isCronBusySkip → skipped → 不计） | **无 failStreak 计数测试**——cronB1Reliability.test.ts:119-121 注释自认「宿主 cronRegister 半边不做」；仅锚定「不记账+下窗口重试」（:107-131） | 修复报告 §四「本轮翻转『受理失败也记账』锚定」表述过强：锚定的只是不记账语义，计数行为无测试（P3-F） |
| 7 | P3 文档/注释漂移+wx 归因 | **部分已修，引入新不实** | cronTools.ts:224-229 注释已改 mkdir 真实描述，但 ：226-227 断言「最后写 holder 者胜出…单持性成立」——该证明无效（§5）；设计文档 §十五 ：437 有 mkdir 升级批注 | — | **§十三-2 批注不存在**：修复报告声称已补「wx 未复现双持/伪 EPERM」复核事实，grep 全 docs 无命中（P3-A）；注释中的无效证明断言对维护者安全攸关（P3-B） |
| 8 | P3 夹具 && | **已修** | cronMultiInstance.test.ts:35-36 mkdirSync 与 writeFileSync 已拆两语句 | 该套件 6/6 过 | 无 |

## 4. 新发现问题清单

### P1-1 锁接管协议无法证明单持：rmSync 无复验 + 归属校验自指 + CS 入口无再验证

1. **标题**：双进程并发接管陈旧锁时可双持，注册表锁与触发锁共同失效。
2. **严重度**：P1（核心互斥保证在现实可发生的条件下破损，命中即静默数据丢失或跨实例重复执行）。
3. **位置**：`src/main/agent/tools/cronTools.ts:263-281`（takeoverPidLockDir）、`:231-236`（fast path 无校验）、`:283-288`（release 仅校验 pid）。
4. **触发条件**：持锁进程死亡/崩溃留下陈旧锁（触发锁现全程持 run 期间且无 TTL，崩溃后陈旧锁长期存续）+ ≥2 进程并发接管（多实例同工作区 tick 相位对齐，或 UI main 进程与 host 进程同时 updateCrons）。陈旧锁存续期间各方每分钟重试，碰撞机会持续累积。
5. **预期 vs 实际**：预期（修复报告 §二-2「任一交错下最后写 holder 者胜出，输者在校验处放弃（从未进入临界区），单持成立」）——恰一进程进入临界区。实际——存在至少三条双持交错（§5），「最后写者胜出」的证明对「先胜者已进临界区、后写者覆盖 holder 并通过自身校验」的时序不成立。
6. **影响**：注册表锁双持 → 并发 RMW → crons.json 丢更新/互覆盖（B1 要消灭的缺陷形态复发）；触发锁双持 → 跨实例同任务并发执行（上轮 P1 防线失效）；且双持后败者的 release 因 holder pid 不匹配静默不删，锁目录状态与双方认知永久不一致。
7. **源码证据**：takeoverPidLockDir 无任何「rm 前重读 holder 确认仍是观察到的死 pid」的复验（:264-268）；归属校验只读回自己刚写的 holder（:275-280，自指）；校验通过到调用方进入临界区之间无再验证；fast path mkdir 成功后写 holder 即 return true（:231-236），无任何归属确认。
8. **复现/验证**：静态交错推演成立（§5，决定性）；实测——修正 harness（临界区持 50ms 使活持有者保持存活）40 轮 0 命中，与「µs 级读取间隙 + ms 级停顿」的窗口分析一致；**未复现不构成反证**（代码路径本身无守卫是决定性依据）。首轮 harness 的 39/60 BOTH_TRUE 被先胜者快速释放退出后的合法接管污染，作废，如实记录。
9. **判断依据**：调用链事实 + 技术必要条件（②层）；修复报告的并发正确性主张被证伪。

### P3-A 修复报告主张「设计文档 §十三-2 已补复核事实」与实际不符

- 位置：`AUTOMATION_B1_FIX_REPORT.md` §二-7 vs `AUTOMATION_RELIABILITY_DESIGN.md` §十三-2（:407）。
- 触发：核查报告主张。预期 §十三-2 含「wx 未复现双持 / O_EXCL 伪 EPERM 16-21 次/300 轮」批注；实际 grep 全 docs 仅 §十五 :437 有 mkdir 升级批注，§十三-2 原文未动。
- 影响：文档可信度——上轮要求修正的「wx 归因」在 §十三-2 处仍然原样留存（「加 wx 写锁后 0 丢 0 撕裂」作为对照结论本身没错，但缺伪 EPERM 漏触发的复核事实）。
- 验证：`grep -rn "伪 EPERM\|未复现双持" docs/` 仅命中两份报告自身。
- 判断依据：需求原文（修复报告自设任务）。

### P3-B 锁协议注释断言无效的并发证明

- 位置：`cronTools.ts:226-227`：「双接管者交错时最后写 holder 者胜出，输者在校验处放弃（从未进入临界区），单持性成立」。
- 影响：该注释是后续维护者理解锁安全性的依据，断言与实现行为不符（§5 交错）。锁协议注释失实在上轮已被定性为安全攸关。
- 判断依据：②层 + 上轮同一问题的定性。

### P3-C runNow 手动路径记账失败静默

- 位置：`entry.ts:501-505`（updateCrons 返回值忽略，无日志）。与已修的自动路径（cronTools.ts:391 有日志）不对称。
- 影响：记账失败时手动触发的 lastFiredAt 未落盘 → 同分钟内跨实例自动 tick 的 55s 去重失效（跨实例本就无触发锁防护，见 §7）。低概率、有自愈（下窗口自动路径记账）。
- 判断依据：②层一致性（同类写者同标准）。

### P3-F 受理失败计 failStreak 无测试锚定（修复报告表述过强）

- 位置：`tests/cronB1Reliability.test.ts:119-121`（注释自认不做宿主半边）；`AUTOMATION_B1_FIX_REPORT.md` §四「本轮翻转『受理失败也记账』锚定」。
- 影响：entry.ts:137 的计数行为（auto-pause 联动）无回归保护，后续重构可静默回退。
- 判断依据：测试质量（新增逻辑缺测试）。

### 观察（不计缺陷）

- 受理失败残留幻影 running 记录（startRun 已落盘、submit 抛错后无 finishRun）→ 孤儿判据可能让下一窗口多等一个窗口（保守无害），记录本身待 B3 interrupted 语义处理。
- done reject 路径（entry.ts:129-131）释放锁但跳过 failStreak——仅 fs/IPC 异常触发，已有日志，可接受边缘。
- takeoverPidLockDir 的 `attempt` 参数已无递增点， vestigial（风格，不列缺陷）。
- recordFailureStreak 锁忙静默（P3-E，并入上轮 #5 残留陈述，见 §3-⑤）。

## 5. 接管算法并发交错分析（能否证明单持：不能）

三条双持交错（A、B 均已通过 acquire 的 EEXIST→读 holder→判死/陈旧检查，进入 takeoverPidLockDir；H=holder 文件）：

**IH-1（一般化，窗口=一次调度量子）**：
```
A: rm(dir)               → 目录消失
A: mkdir(dir)            → dir_vA（A 的）
B: rm(dir)               → 删除 dir_vA   ← B 的 rm 落在 A 的 mkdir 之后
B: mkdir(dir)            → dir_vB（B 的）
B: write(H=B) → read → B → true   ← B 进入临界区
A: write(H=A)            ← 落进 dir_vB（路径重解析，A 无感知），覆盖 holder
A: read → A → true       ← A 也通过校验，进入临界区
```
成立条件：A 在自身 mkdir 与 write 之间被停顿一个调度量子（µs–ms 级），期间 B 完成整套接管。CPU 争用/多核调度下现实可发生。

**IH-1'（慢接管者，无需 µs 对齐）**：
B 在读得陈旧 holder 后停顿；A 完成接管、写入 holder=A、通过校验进入临界区；B 的 rmSync 此刻落在 A 的活锁上（无复验，直接删除）→ B mkdir→write(B)→read→true。**rm 前不复验是决定性缺陷**：接管者会无条件摧毁路径上任何内容，包括另一接管者刚建立的活锁。

**IH-2（挂起创建者+恢复者）**：
创建者 C fast-path mkdir 成功后挂起 >5s（睡眠/严重缺页）；恢复者 R 按 holderless+mtime≥5s 恢复接管成功进入临界区；C 恢复后 writeFileSync(H=C) 落进 R 的新目录（**写入成功，不抛错**）→ C 的 fast path 无校验直接 return true → 双持。修复报告 §二-3 对此场景的论证（「holder 写入抛错→acquire 返回 false→无双持」）不成立：只有当 R 的目录已被删除时写入才 ENOENT，R 在临界区期间目录存在。

**结论：无法证明单持。** 三条交错共享同一组根因：① rm+mkdir+write 三步非原子且 write 不绑定 mkdir 所创建的目录实例；② rm 无内容复验；③ 归属校验自指（读回自己的写）；④ 校验通过到临界区之间无再验证。当前实现**不存在真正的原子所有权转移机制**（纯文件系统上的目录锁 + rm 式接管在协议层面无法给出该证明；需改为「唯一临时目录 + 原子 rename 占位」或接管前/后双重复验 + 校验失败即让位不删除等结构，此处仅指出方向，不由审查者实现）。

实测记录（OS 临时目录，未触碰仓库）：
- v1 harness（无 CS 驻留）：60 轮 BOTH_TRUE=39——**作废**：先胜者 µs 级释放退出后，迟到的 B 读到死 pid 属合法接管，该指标不能区分「顺序重用」与「双持」。
- v2 harness（临界区驻留 50ms，活 holder 期间 any true 即真双持）：40 轮（skew 0–3ms 采样）MUTEX_BROKEN=0、BOTH_TRUE=0、single=40——窗口未被命中，与静态窗口分析一致。

## 6. 锁移交、done 多路径与释放所有权分析

- **移交真实性**：checkAndFire 受理成功后无任何释放路径（cronTools.ts:383-391）；holder pid = host 进程 pid，cronRegister 的 done.then 在同一进程内执行，releasePidLockDir 的 pid 校验通过，移交成立。
- **done 路径覆盖**：resolve（succeeded/failed/skipped/cancelled/timed_out 收敛）→ entry.ts:118-128 释放+条件计数，全包 try/catch；reject（收割中 fs 异常）→ :129-131 释放+日志；submitCronRun 同步失败（startRun/send）→ cronRegister catch :133-143 计数+rethrow → checkAndFire :394 释放；done 在 :108 预挂 catch，无 unhandled rejection。**所有终态路径均有释放，无锁泄漏路径**（挂死=永不终态则锁持至进程重启，已披露；进程死亡则陈旧锁走接管，其竞态风险见 §5）。
- **旧 run 释放新 run 的锁**：不可能——同进程内新 acquire 在旧 release 前必被 holderPid===process.pid → false 拒绝（cronTools.ts:247），释放先于新取得，因果有序；跨进程旧持有者 release 校验 pid 不匹配则不删。
- **所有权强度**：仅 pid（acquiredAt 未参与判定）。进程内移交场景足够；pid 复用残留为已披露风险（设计 §十四-8）。
- **重复释放**：安全（release pid 校验 + 无 holder 不删；测试 cronB1Reliability.test.ts:224-232）。
- **run 终态与释放的竞态**：单线程收割内先释放后计数（:120 先于 :123），计数抛错不回滚释放，顺序正确。
- **不同 cronId 互不阻塞**：锁路径按 id 隔离；注册表锁持锁窗口毫秒级（测试 :201-222 佐证）。
- **多实例一致性**：锁判定全部基于磁盘 holder（无进程内存态），同进程重叠 tick / 跨实例 / 多任务并发行为一致（self-pid 拒绝 :247，活外部 pid 拒绝，死 pid 接管）。
- **测试缺口**：entry.ts 真实 done.then 链路零测试——cronB1Reliability 跨实例用例以 worker 的 releaseCronFireLock 等价动作替代，移交→收割释放的真实宿主代码（entry.ts:118-132）未被任何测试执行。

## 7. runNow 与自动调度并发分析

- 事实：runNow（entry.ts:493-508）不取触发锁，直接 submitCronRun('manual')；手动记账 lastFiredAt 经注册表锁（:501-505）。
- 同实例：手动×自动、手动×手动并发由 session 409 串行化（submitOnce :272），后者走 done → skipped → 不计失败。安全。
- 跨实例：手动×自动、手动×手动均无互斥——两实例可同时执行同一任务（各自进程内 session 独立，互不可见）。自动×自动防重由触发锁+55s 去重承担；手动路径两者都不经过。手动记账 lastFiredAt 缩小随后自动重触发窗口，但并发窗口本身存在。
- 定性：现状语义（B1 之前即如此），非本次回归；修复报告 §三已披露。设计文档 §五将手动路径定义为「手动受理」例外。**维持披露，但明确边界：用户显式动作不消灭跨实例重复执行的可能**——多实例同工作区下手动+自动并发是现实路径。建议（P3，不阻塞）：手动路径受理前同构取触发锁持至终态，或 UI/文档披露双实例手动并发边界。
- 附：runNow 记账失败静默见 P3-C。

## 8. 测试有效性评估与实际回归结果

新增 7 用例逐个评估：

1. **跨实例防重真进程**（cronB1Reliability:178-199）：真 spawn 独立 bun 进程（hold 模式模拟 run 挂死持锁）；轮询锁目录出现（确定性等待）；断言 B 受理被拒验证真实锁拦截而非目录存在性；kill 后接管受理。有效性：高，直接锚定 P1 修复语义。缺口：B 侧为测试进程内 checkAndFire，非第二份完整 app 实例（可接受）。
2. **终态释放/不同 cronId 独立**（:201-222）：worker 300ms 后 release 是 entry.ts done.then 的等价模拟，非真实收割代码。有效性：中。
3. **重复释放不破坏锁**（:224-232）：有效。
4. **双进程确定性同时接管 ×5 轮**（:238-272）：文件屏障（ready 互等）是真同步手段而非 sleep；但**断言不足**——expect(code).toBeLessThan(2) 只检测 exit 2 与超时，双方都 exit 0（都取得锁）静默通过；marker 检测器自身有 write→check 盲窗；5 轮对 µs 级窗口命中概率可忽略——**通过不构成单持证明**（§5 静态分析不依赖它）。有效性：低（回归 canary）。
5. **holderless <5s 不恢复 / ≥5s 恢复**（:274-287）：utimes 回拨确定性构造，有效。
6. **不可读 holder 恢复**（:289-299）：有效。活锁误删防护由 cronMultiInstance:65-78（活外部 pid → skip）佐证。
7. **记账失败注入**（:301-321）：锁忙不抛错、受理成功、锁移交断言有效；未断言日志存在；:315 注释存在自我疑惑但断言方向正确。

其他：双进程 RMW 200×2（cronB1RegistryWorker）真实子进程、无丢失——有效，覆盖 fast path 主场景（含锁忙重试）；不含接管路径并发（该测试中双方进程均存活，接管仅在持有者死亡时发生）。

实测回归（本轮审查者运行）：
- bun test tests/cronB1Reliability.test.ts tests/cronMultiInstance.test.ts tests/automationDefenseRegression.test.ts → **46 pass / 4 skip（CAP 门控）/ 0 fail**（skip：CAP_ONCE/CAP_MAXRUNS/CAP_MISSED_TRACE/CAP_TITLE_SYNC，与 B3/A1 计划一致）。
- bun test tests/cronGateAgentEngine.integration.test.ts tests/automationReadonlyGate.test.ts → **26 pass / 0 fail**（含 A7 allow 规则压不过闸门的双向对照）。
- 未运行：typecheck（tsconfig 带 tsBuildInfoFile，避免写盘）、playwright e2e（需先 build）——修复报告声称通过，未独立复核。

## 9. 回归与工作区检查（H 项）

- **A7 权限闸门**：在且有效——PermissionEngine.ts:344 评估序强制（sessionCronContext + CRON_REGISTRY_LIFECYCLE_TOOLS deny）、entry.ts:333 设置 / :378 回合结束清除；26/26 测试过（含真实 query 循环集成用例）。
- **T2/T3 pin**：翻转规范——automationDefenseRegression.test.ts:144/166/189 标注「[永久守卫·原过渡期 pin 已随 B1 翻转]」，新断言锚定 B1 语义（bAccept < aRunEnd、挂死 1.5s race 不阻塞）；T3 pin#2（错过无痕）保留为过渡期 pin，CAP_MISSED_TRACE=false，符合 B3 计划。无弱化。
- **CAP 状态**：CAP_HANG_GUARD=true、CAP_CRON_SESSION_DENY=true、CAP_MISSED_TRACE=false、CAP_TITLE_SYNC=false、CAP_ONCE/CAP_MAXRUNS=false——与设计 §二十批次一致。
- **cron-gate E2E**：test-results/ui-e2e-report.json 记录 cron-gate 1 expected / 0 unexpected（startTime 2026-11-04T15:10:59Z，duration 3.74s），test-results/ui-e2e-logs/ 下 8 份 cron-gate 运行日志（19:40–19:49 本地）佐证多次运行——修复报告「三连绿」有可核验记录（报告 JSON 仅存最后一次，日志佐证多轮）。
- **7 写者收口**：grep 全量核对——saveCrons 仅存于 updateCrons（cronTools.ts:172）与 recordFailureStreak（cronRuns.ts:170，锁内）；写者清单：UI cron:save/delete（index.ts:668/682）、调度记账/孤儿补记账（cronTools.ts:365/386）、Create/Update/Delete（:447/:525/:495）、runNow（entry.ts:501）。收口完整。
- **锁序**：触发锁→注册表锁单向；done.then 先释放触发锁再取注册表锁，无反向嵌套，无死锁面。
- **非 B1 混入**：渲染层 7 文件、mailer、@playwright/test、e2e 基建、根目录杂物仍与 B1 同工作区——上轮 PR 卫生建议维持：拆分提交，否则基线结论只覆盖 B1 相关文件。

## 10. 未验证风险与证据缺口

1. P1-1 的实测命中未获得（窗口 µs 级）——判定依据为源码级交错证明 + 高置信度静态推理；如需进一步证据，可在开发分支对接管路径加临时诊断日志复测（本审查不实施）。
2. typecheck / build / e2e 本轮未独立复跑（写盘与耗时顾虑）；修复报告声称通过。
3. 双实例真实 app 场景（两份完整实例同工作区）未搭建——触发锁移交与 55s 去重的端到端行为依赖单测+worker 模拟。
4. FAT/exFAT 工作区卷的 mtime 粒度对 HOLDER_RECOVER_MS 的影响未实测（NTFS 为主场景，理论残留）。
5. 修复报告声称「cronB1Reliability 16/16」「自动化 11 套件 0 fail」——本轮实测为 46 pass（3 文件）+26 pass（2 文件），口径不同但方向一致，未逐套件复核全量 11 套件（改为抽查上述 5 个核心文件）。

## 11. 是否允许进入 B2

**不允许。** 进入 B2 前必须：

1. **修复接管协议（P1-1）**：消除 rm 无复验、校验自指、CS 入口无再验证三个根因。结构方向（不由审查者实现）：接管改为「唯一临时目录 + 原子 rename 占位」，或 rm 前重读确认仍为观察到的死/陈旧证据、写后校验失败即让位且不删除对方、校验通过后以不可变目录身份（inode/file-id）绑定临界区。
2. **补强测试**：takerace 断言覆盖「双方 exit 0」情形（双方取得锁=直接失败）；为 entry.ts 受理失败计 failStreak 与真实 done.then 释放链路补可运行测试。
3. **修正文档与注释**：cronTools.ts:226-227 的单持证明断言（P3-B）；设计文档 §十三-2 补批注（P3-A，修复报告已主张但实际缺失）。
4. P3-C/P3-F 可随批处理；runNow 跨实例并发边界建议在 B2 描述中明示。
