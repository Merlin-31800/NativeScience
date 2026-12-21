# Nexus Automation Lock Protocol — Phase 0 报告（锁原语隔离实施与验证）

> 日期：2026-11-05。基线：分支 `feat/artifact-market`，HEAD `de84882`。任务书：用户 Phase 0 授权（§0-§8）。
> 性质：**隔离锁原语实现 + 真实多进程/故障注入/三运行时验证**。未接入任何 Automation 业务调用点；未 commit/push；**不自行宣布整个锁系统 PASS**（Phase 0 通过标准见 §9）。

## 1. 交付物清单与文件归属

| 文件 | 归属 | 说明 |
|---|---|---|
| `src/main/automation/lock-primitive/pidLockDir.ts` | **新增**（Phase 0 授权范围） | 锁协议原语实现（§2）。无任何生产引用（grep 实证零 import）。 |
| `tests/lockproto/worker.mjs` | **新增** | 多进程剧本 worker（非 `.test.` 命名，不进 bun test/vitest 门禁） |
| `tests/lockproto/probe.mjs` | **新增** | T14 语义矩阵 + §8.3 双进程竞态探针 |
| `tests/lockproto/runPhase0.mjs` | **新增** | 套件 runner：每场景独立子进程隔离运行 + 120s 强杀超时；三运行时调度 |
| `tests/lockproto/.build/`（bundle + 调试/补丁脚本）、`tests/lockproto/.tmp/`、`tests/lockproto/results/*.json` | **新增**（测试工件） | esbuild 产物（三运行时共用的同一字节码）、临时工作区、逐运行时结果 |
| `docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_REDESIGN.md` + `..._V2_1_REVISION_REPORT.md` | **修改**（§1 授权的两份文档） | v2.1a 三处更正（异常出口计数/变体 b 矛盾标记/uuid 威胁模型 + #8 宿主义务），改动清单见 `AUTOMATION_LOCK_PROTOCOL_FINAL_DELTA_REVIEW.md` 剩余事项逐项落实；协议机制未动 |
| 本报告 | **新增** | Phase 0 交付 |

未触碰：`cronTools.ts`、`entry.ts`、`cronRuns.ts`、`cronRunnerCallback`、注册表/触发锁调用点、既有测试、配置（git status 实证见 §10）。

## 2. 实现（src/main/automation/lock-primitive/pidLockDir.ts，约 830 行 TS）

与 v2.1 §4.3 伪代码逐步对应（代码内以 L1/L2/P1-P3/GATE/E1/E2/RV/R1/RV2/RS1-RS3/R2/R3/H1/H2/RL0-RL4 注释锚定）：

- **acquire 组合入口**：RETRY_BUDGET 循环；mkdir 原子仲裁（唯一授予点）；PUBLISH 仅从 L2-created 进入（P0 控制流保证）；私有 `.session.<uuid>`/holder.staged → `link()` 发布（EEXIST 不覆盖）；GATE 必选 uuid 复验；E1/E2 分类（self/alive/dead+快照/fresh/holderless/文件残留迁移）；RECOVER_DEAD=RV→R1→RV2→违配 RESTORE（RS1/RS2/RS3）→R2 门内清理→R3；RECOVER_HOLDERLESS=H1/H2。
- **release 组合入口（唯一释放通道）**：RL0 形状校验（伪 token 不触达文件）→ RL1 同步状态机（consumed 停止）→ RL2 盘面 uuid 复读（ENOENT 有界重试等 RESTORE 在位复原）→ RL3 卸载（含卸载确认读，防注入假成功）→ RL4 rmSync 限自有 session + rmdir（ENOTEMPTY 留 GC）。**模块不导出任何 lockPath 版 release**；`releaseLegacyForMigration` 为 §4.4 迁移专用内部方法（验 pid 归属 + 无 uuid 双条件）。
- **细粒度步骤**（§8.1 要求）：全部步骤独立导出供 worker 剧本编排；**§4.6 事件在细步骤内发射**（steps 剧本模式同样可观测），组合层只做控制流不重复发射。
- **准入门 helper**（§4.5）：C1a 己方 session（rmSync recursive，协议唯一递归删点）/C1b 己方 reaping（RV2 字节验证）/C2 他人 reaping（可读且 pid 判死）/C3 他人 session（mtime 超龄）；**C4=结构保证**：holder 的 unlink/rename 调用点穷举仅 RL3/R1/E2 文件残留三处（grep 可验证）。
- **故障注入面**：`opts.io` 可注入 FS 原语（§8.1 worker 端包装；生产不传=真实 fs）；注入只改变「原语是否成功」，不改变协议分支。
- **可注入参数**：`recoverMs/retryBudget/ioRetry/ioRetryDelayMs/now/aliveLogIntervalMs/log`。
- **`fsSupportProbe`**（§6.2 启动断言）：mkdir-EEXIST/rmdir-ENOTEMPTY/rmdir 空/unlink 拒绝目录/link 创建+同 inode+link-EEXIST-不覆盖（七项=通过判据），rename 替换语义与「写入被替换父目录→ENOENT」为记录项。

## 3. 测试架构（隔离 + 真实多进程）

- **每场景独立 OS 子进程**（spawn 真实可执行文件，零 Promise/线程模拟）；SIGKILL 由 worker 剧本 `DIE` 步骤自施加（精确到协议步骤）；FS 故障注入经 `opts.io` 包装（persistent/once/rotate 三模式）。
- **确定性同步**：文件存在性屏障 + go 文件门控，不依赖时序猜测；worker 与父进程间 stdout JSON 行协议。
- **断言口径**（§4 任务书）：每场景断言唯一合法 owner（账本 JSONL 重放：同 lockPath 持有区间重叠 ≤1 + 敞口按 pid 存活关账）、holder 字节与 owner uuid 精确一致、reaping/session/staged 终态、后续 acquire 行为、楔死边界；**不做「没有双持」式弱断言**。
- **共用工件**：worker 引用 esbuild 产物 → 三运行时执行**同一份字节码**（杜绝「源码一致、产物漂移」）。
- runner 对每个场景子进程 120s 强杀（本轮调试中曾发现并修复：await 句柄 thenable 自解析递归导致的进程内死循环——修复后子进程隔离保留为防回归设计）。

## 4. 多进程测试结果（A/B/C/D × 32 场景 × 3 运行时 = 96/96 PASS）

逐场景 PASS 明细见 `tests/lockproto/results/{bun,node,electron}.json`（含每场景 failures 数组=空）。覆盖映射（任务书 §3 → 场景 id）：

- **A acquire 与互斥**：A1 双进程屏障同时 acquire（恰一 ok，败者 holder-alive/fresh-dir）；A1b 组合+步骤混合模式；A2 四进程竞争（恰一）；A3 失败-释放-重试交接；A4 mutate 注入（holder 每次读取字节轮换）→ RETRY_BUDGET 耗尽 + WARN acquire-exhausted + 盘面 untouched；A5 同进程重复 acquire 自拒（不发第二 token）；A6 新鲜空目录 fail-safe。
- **B 恢复与竞态**：B1 三进程同时接管死 holder（恰一，终态无残留）；B2=T-desync a（RV 失步必 changed，B 字节无损）；B3=T-desync b（R1 违配→RV2 检出→RS1 复原→RS2 同体→RS3 清理，holder=U_B 原字节、零残留、CRITICAL race-restored 恰一次、C 无 CS enter）；B4=RESTORE 与 owner release 交错（两种结局均断言：重试窗等到复原→released；未等到→noop-missing+幻影 holder→B 进程退出后自愈，§10-4 边界实证）；B5=holderless 相位 c（新鲜 session C3 豁免→老化后 H1 清理接管→原获取者 P3 ENOENT 干净放弃）；B6=清理准入门逐门断言（活 pid reaping 保留/不可读 reaping 保留/新鲜 session 保留/超龄 session 删除/死 holder 链回收；**垃圾字节 reaping 永不被协议删除=诚实楔死**）；B7=RS1-EEXIST 分支（**注入式等价，如实标注**，五项捕获目标全过）；B8=T-gate（外来 uuid 必拒）；B9=T-obs（holder-alive INFO 同 pid 限频 1 条）。
- **C release 令牌**：C1 浅拷贝令牌三向（活令牌克隆释放己方锁=uuid 同一性；消费后克隆→RL1 拦截；旧 uuid 令牌撞新 owner→RL2 拦截+字节无损）；C2 伪造令牌（错 uuid/noop-mismatch、非对象/类型坏/bad-token）；C3 跨 lockPath 令牌拒绝；C4=B1 遗留 holder 迁移（死 pid 接管→新 holder 带 uuid；他 pid 遗留释放拒绝；本 pid 遗留经迁移方法释放）；C5=release/acquire 交错（RL4 注入失败→诚实 dir=error→holderless 收敛）；C6=RL3 持续失败（ERROR release-failed；token 消费无重试通道；残留阻断活 pid；持锁进程退出后 RECOVER_DEAD 回收）；C7 双重 release no-op。
- **D 故障注入**（每项注入点/预期状态/检测目标在场景内断言）：D1=P3 后 SIGKILL（holder+session 残留→老化后 C3 清理接管）；D2=P2 后（staged 残留→同收敛）；D3=L2 后（空目录→H2）；D4=R1 后（孤立 reaping→新鲜期阻断→老化 C2 回收）；D5=link 持续 EPERM（P3 fail-closed→staged 残留→收敛）；D6=rename 持续 EPERM（R1 中止零破坏→holder 原字节）；D7=rmdir 持续 EPERM（fail-safe false→无损坏→收敛）；D8=RS3 注入失败（CRITICAL restore-residue{cleanup}→ghost reaping（内容 pid 活）→释放 enotempty-gc→活 pid 期间不可接管→**内容 pid 退出后 C2 回收自愈=楔死边界实证**）。
- **自然 RS1-EEXIST 的可达性结论（重要，如实报告）**：控制流穷举表明，无论「恢复者 vs 接管者」还是「恢复者 vs 恢复者」，确定性自然 EEXIST 仍不可达——双恢复者进入 RESTORE 都需要 RV2 mismatch，而 mismatch 的唯一非撕裂读来源不存在（`reaping.<uuid>` 名字私有：他人只能经 C2 删除→ENOENT 分支；rename 双成功机理未探究、不可依赖；撕裂读只能概率盲打）。因此 B7 以**注入式等价**（注入 RV2 读失败）确定性覆盖分支逻辑，并已在场景与本文档标注「注入式、非自然交错」。此结论比最终复核的建议（改为恢复者 vs 恢复者）更进一步：**该重设计方向同样无法确定性自然构造**，需在设计文档层面如实声明（见 §7 差异清单 D-3）。

## 5. 运行时兼容性（T14 + §8.3，同 NTFS 卷 Windows 10.0.26200 x64）

| 运行时 | 版本 | 语义矩阵 | 竞态探针（双真实进程×50轮×3组） |
|---|---|---|---|
| bun | v26.3.0（bun.exe） | 10/10 项符合预期 | mkdir/link 单胜者=true；rename 单移动=true |
| node | v24.16.0（D:\nodejs） | 同上 | 同上 |
| **Electron 内置 Node** | **v20.19.1 / electron 34.5.8**（`node_modules/electron/dist/electron.exe`，ELECTRON_RUN_AS_NODE=1，process.versions.electron 实证） | 同上 | 同上 |

- 语义矩阵明细（三运行时一致）：mkdir-EEXIST=ok、rmdir 非空=ENOTEMPTY、rmdir 空=ok、unlink 拒绝目录（EPERM/EISDIR）=ok、link 创建=ok、link 同 inode=ok、link-EEXIST-目标原样=ok、rename→不存在=ok、**rename→已存在=ok:replaced（协议全局禁用，仅记录）**、写入被替换父目录下的私有路径=ENOENT。
- 竞态探针观察：本轮 50 轮/组、每轮独立目录的构造下 rename 未出现双成功（与附录 A 100 轮同源持续竞争的 198/199 形态不同——样本构造不同，如实记录，不作普遍性结论）。mkdir/link 单胜者每一轮成立。
- **T14 结论：Electron 内置 Node 门槛通过**（此前三轮审查悬置的「未实测不默认通过」项，本轮已实测关闭）。

## 6. 故障注入汇总（位置→预期→检测目标）

| 注入 | 位置 | 预期 | 检测目标 | 结果 |
|---|---|---|---|---|
| SIGKILL | L2 后/P2 后/P3 后（D1-D3） | 各相位残留态→新鲜期阻断→老化后门内清理→收敛 | 残留收敛、无双持 | PASS×3 运行时 |
| SIGKILL | R1 后（D4，T-restore-crash） | 孤立 reaping 楔死窗→老化 C2 回收 | 楔死边界=内容 pid 死亡 | PASS |
| link 持续失败 | P3（D5） | fail-closed publish-error，staged 残留收敛 | 不半发布 | PASS |
| rename 持续失败 | R1（D6） | r1-error 中止零破坏 | 无复验不破坏 | PASS |
| rmdir 持续失败 | R3（D7） | fail-safe false→无损坏收敛 | 不静默破坏 | PASS |
| unlink 持续失败 | RL3（C6）/RS3（D8） | ERROR release-failed+token 消费不可重试+pid 死后回收 / CRITICAL restore-residue+活 pid 楔死+pid 退出自愈 | §10-6/7 残留边界 | PASS |
| 读失败/字节轮换 | RV2（B7）/E1-RV（A4） | RS1-EEXIST 分支五项捕获 / budget-exhausted+盘面 untouched | 分支逻辑+fail-safe | PASS |

失败场景分类（任务书 §4）：本轮**无安全性失败、无双持、无旧 token 删新 owner、无误删他人对象**；观察到的「允许的停摆」：活 pid reaping 楔死（D8/B6/C6，按设计边界自愈）、垃圾字节 reaping 永久阻断（B6，非协议产物残留→需人工，已在 §7 披露）；无环境不支持项（NTFS 全语义可用）。

## 7. 设计协议 ↔ 实际实现差异清单

1. **D-1（措辞级）**：RS3-ENOENT 的日志级别——设计 §4.3 行内写 `CRITICAL`，§4.6 表定义 `reaping-gone`=WARN。实现按 §4.6 表=**WARN reaping-gone**。
2. **D-2（补充）**：RV2 读失败（持续不可读）设计只枚举「相等/不等/ENOENT」；实现按 §4.2「比对失败一律按状态已变安全处理」总则归入 **mismatch→RESTORE**（复原对象是 RV 已验证过的内容，安全方向）。
3. **D-3（结论级，建议设计文档补记）**：自然 RS1-EEXIST 的确定性构造在「恢复者 vs 恢复者」重设计方向下**仍不可达**（论证见 §4 末）——确定性覆盖只能注入式等价。B7 已按注入式实现并标注。
4. **D-4（实现细节）**：release RL3 增加「卸载确认读」——设计未要求；动机=故障注入假成功/异常介质下不静默放行，语义无损。
5. **D-5（实现细节）**：holder-alive 的 ageMs 取 holder 的 acquiredAt 字段（存在时）；日志字段与 §4.6 一致。
6. **D-6**：`releaseLegacyForMigration` 按 §4.4 实现但命名独立于 release 面（设计要求「迁移专用内部方法，不对上层暴露 lockPath 版 release」——已满足，导出名显式含 Legacy/Migration）。
7. **D-7**：probe 中「写入被替换 session 目录→ENOENT」的探针构造在首轮误写为替换 session 自身（路径重建后可写，探针假阴性）——已修正为替换**父目录**（与 §6.1 语义行一致）。

无协议核心简化：所有权验证（RL0-RL4 全链）、清理门（C1-C4）、RV/RV2/RESTORE、RS2/RS3、GATE 必选、RECOVER_MS/RETRY_BUDGET/IO_RETRY 语义均按 v2.1 实现，未发现「设计无法映射为可靠代码」需要停止的点。

## 8. 测试基建自身缺陷记录（诚实性）

开发过程中发现并修复的测试侧缺陷（不影响模块，记录备查）：① runner await 句柄以自身为决议值的 thenable → 规范自解析无限递归（100% CPU 死循环）→ 改为退出后先 delete 再 res + 子进程隔离；② 竞态探针 b 方预写竞争源会人为制造 rename 双成功 → 改为仅 a 方预置；③ 探针 writeIntoReplacedSession 误替换 session 自身 → 假阴性 → 改替换父目录（此为模块 probe 修正，入 §7-D7）；④ A1/A2/B1 首版「恰一 ok」断言在屏障 2ms 粒度下可被「胜者完整走完释放」穿透 → 改持锁型屏障；⑤ B3/B7/D8 的 CRITICAL 断言最初依赖组合层日志，细步骤模式无事件 → 事件发射下沉细步骤（模块改进）。

## 9. Phase 0 通过标准对照与剩余风险

**通过标准**：隔离原语在声明支持的运行时（Windows/NTFS × bun v26.3.0 / node v24.16.0 / Electron 内置 Node v20.19.1）满足已定义的安全性与活性要求（32 场景 × 3 运行时全绿 + 账本零重叠 + 终态字节级断言全过），**剩余限制均有明确证据**：

1. 判活两向误判（§10-1/2）、RV→R1 µs 窗、FS 语义经验性——设计已声明，本轮探针再次实证语义成立，未消除（协议族共性）。
2. **非 NTFS / 网络卷未实测**——不宣称支持（任务书 §5）；`fsSupportProbe` 为 fail-closed 门槛。
3. 垃圾字节 reaping 永久阻断（B6）——协议不可删（C2 禁不可读即删），属非协议产物残留→人工清理；设计 §4.5 未明示此「永久版」形态，建议 Phase 1 前补一句披露。
4. 竞态探针样本量 50 轮/组/运行时（设计附录 A 为 100 轮）——原语级证据，非协议正确性依据（§8.3 定位）。
5. 混合版本共存窗口、挂死持锁（B2 范围）——维持设计声明。

## 10. 工作区核对（结束基线）

branch=`feat/artifact-market`、HEAD=`de84882`（全程未变）、0 staged；`git status --porcelain -uall` 较开工基线（87 行）的增量全部为 Phase 0 授权新增：`src/main/automation/`（1 文件）、`tests/lockproto/`（worker/probe/runPhase0 + .build/.tmp/results 工件 + 本报告）。既有 19 modified + 既有 untracked 未触碰（两份设计文档属既有 untracked 目录内的授权修改）。无 reset/checkout/clean/stash/commit/push。

**本报告不宣布整个 Automation 锁系统 PASS。Phase 0 按 §9 标准达成；等待独立 Pre-PR Reviewer 审查与下一步授权。本轮绝不进入 Phase 1。**


## 附录（GATE 修复轮补记，2026-11-05）

- **D-8（审查后修复）**：GATE 段两处所有权出口缺陷（独立审查 P2-1/P2-2）已在 v2.1b 修复，详见 `AUTOMATION_LOCK_PROTOCOL_PHASE0_GATE_FIX_REPORT.md`；本文档 §2/§4 中「gate 返回 pass/fail/error」的行为描述以 v2.1b 为准（新增 pass-session-residue/fail-cleaned/fail-residue 出口与 session-residue/gate-residue 两事件）。
- 本报告原 §7-D1~D7 差异清单维持有效；新增 D-8 后全量差异以 GATE_FIX 报告 §9 为准。
