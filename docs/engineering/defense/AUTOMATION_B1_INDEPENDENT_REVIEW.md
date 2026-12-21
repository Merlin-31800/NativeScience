# Automation B1 独立 Pre-PR 审查报告（2026-11-05）

> 由 Pre-PR Reviewer Sub-agent 独立执行（基线 feat/artifact-market @ de84882，36 status 行未提交改动），本文件为主 Agent 按审查协议转存的 Reviewer 原文，未经主 Agent 修改审查内容。

## 变更概述

本次改动将 cron 调度从「等完整执行」重构为「受理先行」：checkAndFire 只等 startRun+submit 受理即记账 lastFiredAt 并释放触发锁，run 终态改由宿主 done.then 异步收割 failStreak；注册表 crons.json 的全部写者（调度记账/孤儿补记账/CronCreate/Update/Delete/recordFailureStreak/runNow/UI cron:save+cron:delete）统一收口到 `updateCrons` 跨进程写锁内 RMW；锁协议由 wx 文件锁迁移为 mkdir 目录锁+holder pid 判活接管；saveCrons 改 tmp+rename 原子替换。同批含 A7 无人值守 cron 会话闸门（PermissionEngine 层 deny 生命周期工具）、双进程 RMW 新测试、崩溃窗口孤儿记账判据，及多处与本任务无关的同工作区未提交改动（渲染层 7 文件、mailer、e2e 基建、@playwright/test 依赖）。

## 审查范围

- **基线**：调度方明确给定 `feat/artifact-market @ de84882`，工作区未提交改动为审查对象。已核实 `git status`（36 行）与 HEAD 一致；B1 核心改动 diff 逐一读取。
- **风险评级：高**——触及调度核心语义、跨进程持久化写入、并发锁协议、无人值守路径，且删除/重写既有触发锁行为。按高深度执行。
- **加载检查域**：通用与需求 + 并发可靠（锁/调度/崩溃窗口）+ 回归兼容（既有触发锁行为被改造）+ 安全权限（A7 闸门/注册表写入面）+ 测试质量（新增双进程测试与 pin 翻转）。均全程执行，无中途放弃。
- **实测**：`bun test` 5 个目标测试文件（39+26 pass / 0 fail）、全量 bun 套件失败清单、wx/mkdir 锁协议独立实验（自写，仅写 OS 临时目录）、holderless 死锁复现、接管竞态 250 轮压力。**未运行**：typecheck（可能写 tsbuildinfo）、playwright e2e（需先 build 数分钟，实施方已跑、我只做静态审查 spec）。

## 问题清单

### 问题 1（P1）：B1 释放时序削弱乃至移除了跨实例「同任务不并发执行」保护

1. **标题**：触发锁改为「受理后即释放」后，多实例同工作区对同一长任务失去串行化，每分钟级任务实质永久双跑。
2. **严重度**：P1。
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:338`（抢锁）、`:356-370`（受理+记账后于 ：371-374 finally 释放）；`D:\nexus\src\main\host\entry.ts:113-128`（回调只等受理）、`entry.ts:256`（409 忙判据按 host 进程内 turns 表，跨实例不可见）。
4. **触发条件**：两个 app 实例打开同一工作区（cronTools.ts:179-182 注释承认的既有场景，2026-11-01 修复的目标场景）+ 任务 run 时长 >60s 或实例 tick 相位差 δ∈(55,60)s。
5. **预期 vs 实际**：预期（设计 §十四-1/2 与旧实现）——另一实例持有触发锁期间本实例跳过，同窗口至多一次执行。实际——B1 在受理后毫秒级释放触发锁：实例 B 的 tick 在 A 记账 55s 后到达时，55s 去重放行（`cronTools.ts:343`）、孤儿判据不触发（A 已即时记账，`startedAt - lastAccounted ≈ 0`，`:348`）、触发锁空闲 → B 受理；B 宿主的 cron-X 会话空闲（跨进程无忙信号）→ 真实并发执行。推演：每分钟级 cron 在**任意相位差**下 B 每 >55s 即重触发（A 的旧 run 未结束也拦不住）；小时/日级 cron 在 δ∈(55,60)s（约 5% 相位组合）下同窗口双触发。B1 前触发锁持至 run 终态（git diff 对照旧实现 `await cronRunnerCallback` 全程持锁），跨实例完全串行。
6. **影响**：重复执行无人值守任务——重复邮件、重复副作用（含 allowRepoWrites 任务的重复 git 推送类操作）；正是 B1 所在防线（「防同分钟双触发」注释，cronTools.ts:337）宣称要防的问题。
7. **源码证据**：见第 3 项各处；设计文档 `AUTOMATION_RELIABILITY_DESIGN.md:419-421` 竞态表 1/2 行断言「重复执行=否」与实现不符（该表按同实例重叠 tick 推演，未覆盖跨实例相位/长 run）。
8. **复现/验证**：静态推演+置信度（高）；双实例双进程复现需两份 app 实例，未搭建。可按「实例 A tick :02、实例 B tick :58、每分钟 cron、run 5 分钟」时序复现。现有测试全部单进程模拟回调，无跨实例触发语义测试。
9. **判断依据**：调用链事实 + 技术必要条件（②层：多实例防重是既有已交付行为，B1 直接回退）。
**修复方向（小改动）**：触发锁改在 done.then 收割完成后释放（entry.ts:118 处持 workspace+cronId 释放），同实例解耦由 busy-skip 继续保证，跨实例串行恢复；或触发前增加「runs.jsonl 最新记录 running 且属本窗口 → 视为忙」的跨实例检查。

### 问题 2（P2）：死锁接管存在「双持锁」竞态——rmSync 不校验当前持锁者

1. **标题**：两进程同时判定陈旧锁并接管时，后者的 rmSync 可删除前者刚重建的新锁目录，导致双进程同时进入临界区。
2. **严重度**：P2。
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:256-262`（读 holder 判死后无条件 `rmSync(recursive)` + 重建），对照 `:266-271` release 路径反而有 `pid === process.pid` 校验。
4. **触发条件**：陈旧锁（持锁进程已死）+ 两进程在同一毫秒级窗口内走到接管路径（如崩溃后双实例重启、同一 cron 分钟同时到期）。B 读到死 holder → C 也读到死 holder → B rm+mkdir+写 holder(B) → C 的 rmSync 删掉 B 的新目录 → C 建目录持锁，B 仍自认为持锁。
5. **预期 vs 实际**：预期互斥（B1 核心保证）；实际该交错下两进程同时在临界区——注册表锁双持=丢更新（正是 B1 要消灭的缺陷形态），触发锁双持=同窗口双触发。
6. **影响**：低概率高后果，命中即静默数据丢失。
7. **源码证据**：如上；实施报告 §三 记录的 MUTEX_BROKEN（iter 2）与此同族（当时归因 mtime，代码改为 holder 不可读 fail-safe 后，本路径成为残余）。
8. **复现/验证**：静态交错推演成立；我做了 250 轮「死 pid 锁双进程抢接管+marker 互斥断言」压力（144/116 次进入临界区）**未复现**（窗口微秒级，与推演一致）——标「静态推断+置信度高、实测未复现」。
9. **判断依据**：调用链事实（②层）。
**修复方向**：接管重建后重读 holder 校验 `pid === process.pid` 否则立即释放返回 false；rmSync 前重读 holder 确认仍是观察到的死 pid。

### 问题 3（P2）：holder 写入失败/崩溃留下永久死锁目录，无 TTL、无自愈、用户侧报错误导

1. **标题**：mkdir 成功后 holder 写入失败（崩溃/ENOSPC/杀软占用）→ 无 holder 目录永久不可接管，cron 子系统与注册表写入整体停摆，仅能人工删目录。
2. **严重度**：P2（实施报告 §七-2 已披露为已知取舍，但后果为「永久+静默+全子系统」，且缓解手段未落在任何用户可见处，代码注释亦未按 `shortcut:` 形式写明）。
3. **位置**：`D:\nexus\src\main\agent\tools\cronTools.ts:237-238`（mkdir 与写 holder 两步非原子）、`:246-254`（holder 不可读一律 fail-safe 返回 false）；受影响入口：触发锁 `:338`（任务静默不再触发）、`updateCrons :165`（UI cron:save/cron:delete 永远抛「请稍后重试」——重试永远不会成功，报错误导）。
4. **触发条件**：持锁进程在两行之间崩溃/断电，或 holder 写入抛错（此时 acquire 自身返回 false，目录残留）。
5. **预期 vs 实际**：预期陈旧锁可自愈（死 pid 接管）；实际 holderless 目录对所有进程永久返回 false。
6. **影响**：单个任务或整个注册表的写入/调度静默停摆，恢复需知晓内部实现的人手工删除 `.nexus/crons.json.lock` 或 `cron-*.fire.lock`。
7. **源码证据**：如上；`:218-225` 的 `isFreshLock`（mtime<2s 判定）为**死代码**，从未被调用——疑似放弃的 TTL 自愈方案残骸。
8. **复现/验证**：**已实测复现**——bun -e 载入仓库模块，手工建无 holder 的锁目录后 `acquireCronRegistryLock` 返回 false（永久）。
9. **判断依据**：技术必要条件（②层）+ 已实测。
**修复方向**：启动/挂载时清理「holder 缺失且 mtime 超过阈值（如 5s）」的锁目录（isFreshLock 已有现成判据）；至少将 cron:save 的锁忙报错与「永久卡死」区分并提示清理路径。

### 问题 4（P3）：受理后记账失败（updateCrons 返回 undefined）被静默忽略

- **位置**：`cronTools.ts:366-370`（记账）与 `:349-353`（补记账），返回值均未检查，无日志无重试。
- **触发**：注册表锁被 UI/另一实例持有瞬间。**后果**：lastFiredAt 未落盘 → 55s 去重失效 → 与问题 1 的窗口叠加扩大同窗口重复受理面；孤儿分支可下一 tick 自愈，受理记账分支不能。
- **判断依据**：②层（写序 Y 的「标记殿后」一步可静默丢失）。**建议**：记录日志即可。

### 问题 5（P3）：recordFailureStreak 锁忙静默丢弃失败计数；done.then 回调无 catch

- **位置**：`cronRuns.ts:157`（锁忙返回 `{0,false}`，与「任务不存在」不可区分、无日志）；`entry.ts:118-124`（旧代码在 try/catch 内 await，`recordFailureStreak` 若因 saveCrons 抛错——磁盘满——现成为未处理 rejection，失败计数静默丢失且无日志）。
- **判断依据**：②层（并发可靠性）。影响小（锁窗口毫秒级），加固建议。

### 问题 6（P3）：受理失败仍记账——持续受理失败的任务静默不执行且不会自动暂停

- **位置**：`cronTools.ts:356-363`（回调抛错被 console.error 吞掉后仍执行 ：366 记账）；`shouldCountFailure` 链路（entry.ts:118-124）只覆盖 done 终态，不覆盖受理抛错。
- **后果**：受理链路持续失败（如宿主队列异常）的任务每窗口被标记「已触发」，无 failStreak 累积、无 auto-pause、无邮件——比旧实现更值得警惕（B1 后受理失败成为主要失败形态），但留有 console.error 痕迹。语义与旧版一致（非回归），按加固建议报。

### 问题 7（P3）：锁协议文档与注释漂移 + wx 归因不实（文档可信度问题）

- **位置**：`cronTools.ts:151-152` 注释「复用触发锁的 wx+pid 判活+接管协议」（代码已是 mkdir，注释过期）；设计文档 §十三-2（`AUTOMATION_RELIABILITY_DESIGN.md:340/407`）「加 wx 写锁后 0 丢 0 撕裂」、§十五（:437）仍写「wx 抢占模式」——与实施报告 §三（wx 互斥失效、迁移 mkdir）直接矛盾，文档未回改。
- **独立实验证据**（本机 bun 1.4.2 / Windows，每运行时双进程 × 300 轮 marker 互斥断言）：wx 文件锁**未复现双持锁**（bun 组 0/600、node 组 0/600 次互斥破坏）；wx 的 `unlink` 释放无失败（600 次单进程 0 EEXIST 残留）；真实的 bun 特有异常是 **O_EXCL 创建时伪 EPERM**（bun 组 16/21 次/300 轮，且多数发生在文件不存在时；node 组仅 3-6 次）与高得多的 EEXIST 重试（bun max 2342 连续 vs node 48）。旧生产代码 `code !== 'EEXIST' → return false` 会把伪 EPERM 误判为「锁被持有」→ fail-closed 漏触发——**迁移 mkdir 方向正确，但实施报告给出的根因（unlink 延迟→持续 EEXIST→双持锁）与实测不符**。锁协议的正确注释对后续维护者是安全攸关的，建议修正。

### 问题 8（P3）：测试夹具依赖 mkdirSync 真值返回，holder 可能被静默跳写

- **位置**：`tests/cronMultiInstance.test.ts:35` `fs.mkdirSync(lockFile(...), {recursive:true}) && fs.writeFileSync(..., 'holder', ...)`——recursive mkdir 无新建时返回 undefined，`&&` 短路导致 holder 不写。当前用例目录全新故恰好成立，但若夹具复用目录将静默测到「holderless fail-safe」分支而非「存活 pid 拒绝」分支。改为分号两语句即可。

## 遗留问题独立核实（调度方 a-d）

- **a. bun 全量失败清单**：我实测 1378 tests / 22 fail / 7 error（与实施方 1292/18 口径不同，套件在增长）。去重后 **17 个唯一失败**：Word 契约/论文夹具 ×8（真实文档 fixture 缺失）、WS 网关 mock 超时 ×5（含「AgentEngine E2E 负向 abort」4005ms，均为 waitFor timeout 族）、docx_image_search 真实网络 ×1、R6 真实后台进程 ×1、R7 Skill 阶梯 ×2。**0 个属 cron/自动化模块**；「第 18 个」在我环境中并入网关超时族（该族负载敏感、数目逐次波动）。另有 7 个 error 为裸 `bun test` 扫到 `e2e/*.spec.ts` 的 playwright `test()`（`package.json` 的 `test` 脚本已限定 `tests/`，裸跑才有）——非 B1 问题。
- **b. cron-gate E2E 首跑失败**：**无法验证**——首跑无详情留存，环境性归因无证据支持也无证据反驳。spec 本身静态审查质量良好（真实 app+mock LLM、断言 deny 文案回喂、crons.json 持久化副作用、交互零污染）。建议连跑 3 次给出 flake 率后再下「环境性」结论。
- **c. holder 死锁目录人工清理边界**：路径明确（`.nexus/crons.json.lock`、`.nexus/cron-*.fire.lock` 整目录删除，实施报告 §七-2 有记载），删错最坏后果是重建锁，安全；但仅存在于内部工程文档，终端用户无引导——并入问题 3 处理。
- **d. busy-skipped 噪声**：确认每忙 tick 落一条 running→skipped 记录（`startRun` append + `finishRun` 全量重写 runs.jsonl，两次文件写），不计失败、不误 auto-pause（cronRuns.ts:114-116），MAX_RUNS_PER_CRON=100 封顶——副作用是长任务期间挤出真实历史记录 + 写放大。**可接受为 DEFERRED（B4），不构成 B2 前置条件**。

## 已确认安全的设计（附证据）

- **mkdir 目录锁互斥核心**：mkdir 排他在 node/bun × Windows 成立；同进程重入拒绝、死 pid 接管、存活外部 pid 拒绝、旧 wx 文件锁迁移接管全部实测通过（`cronB1Reliability.test.ts:168-182` + Reviewer bun -e 实验：旧格式文件锁接管 true、释放后再取 true）。
- **7 写者收口完整**：grep 全量核对——saveCrons 仅存于 `updateCrons`（cronTools.ts:172）与 recordFailureStreak 锁内（cronRuns.ts:170）；调度记账/补记账/Create/Update/Delete/runNow/UI save/delete 逐一读调用链确认锁内 RMW、按 id 合并不复活已删任务（测试覆盖 ：60-77）。
- **锁序单向**（触发锁→注册表锁，无反向嵌套）：逐一核对全部持锁路径，无死锁面。
- **saveCrons tmp+rename**：崩溃窗口旧文件保留、tmp 下次覆盖；Node 在 Windows 的 rename 走 MOVEFILE_REPLACE_EXISTING，覆盖语义成立；tmp 为固定名但所有写者互斥，无并发写 tmp 面。
- **孤儿判据健壮**：loadRuns 按 cronId 过滤 + ISO 字符串排序可靠（cronRuns.ts:31-34）；正常受理-记账间隔毫秒级，60s 阈值不会误伤长 run（判据是受理-记账间隔而非 run 时长）；判据误触发时补记账值 ≈ 正常记账值，无实际损害；补记账失败下 tick 自愈；崩溃 <60s 内重启的漏判仅落在每分钟级任务上，下窗口触发本属调度语义，无真实漏判。60s 恰好边界（gap=60000 不 >60000）影响可忽略。
- **A7 闸门**：PermissionEngine fail-closed deny 压过 bypass/allow 规则、含全部别名、有防漂移测试；回合结束复位；26/26 测试通过；e2e spec 静态审查无 loophole（拒绝先于执行、断言持久化零副作用）。
- **T2/T3 pin 翻转**：断言方向随有意的行为变更翻转并注明依据，非弱化；CAP 门控的 4 个 skip 为有意保留。

## 测试覆盖缺口

1. 跨实例触发语义（问题 1）——现有全部触发测试为单进程模拟回调。
2. 接管双持竞态（问题 2）与 holderless 死锁（问题 3）——无测试。
3. saveCrons 失败注入（设计 §二十-B1 验收第 5 项）——仓库内无对应测试，实施报告引用的压测脚本在 node_modules 临时目录（不入库、随其消亡）。
4. updateCrons 锁忙路径（问题 4）无测试。

## 待验证事项

- 问题 1 的真实双进程复现（需两份 app 实例同工作区）；问题 2 的实测命中（窗口微秒级）。均已完成静态调用链验证，标注为「静态推断+高置信度」。
- cron-gate E2E 连续多次运行的 flake 率（首跑失败详情已不可得）。
- typecheck 与 e2e 本次未运行（写盘/耗时顾虑），实施方声称通过，未独立复核。

## 结论

**BLOCK**（对应 FAIL，不可直接合入）——存在一个未解决 P1（问题 1：B1 释放时序对多实例防重构成实质回退，每分钟级任务跨实例永久双跑），且问题 2/3 的锁协议边界（接管双持、holderless 永久死锁）应在同一批修复并补测试。修复面小：触发锁延至收割完成释放（或跨实例 running 检查）、接管路径加 holder 校验、启动清理无 holder 陈旧锁目录。问题 4-8 可随批处理或列为条件项。另请调度方注意 PR 卫生：当前工作区混有渲染层 7 文件、mailer、@playwright/test 依赖与整套 e2e 基建等非 B1 改动，建议拆分提交，否则本次审查的基线结论只覆盖 B1 相关文件。
