# Nexus Automation 锁协议 v2.1 窄范围 Delta 复审报告（独立审查，2026-11-05）

> 审查者：独立 Pre-PR Reviewer。范围严格限定为 v2.1 增量（release 令牌 RL0-RL4、RESTORE-OK RS2/RS3、测试矩阵 delta、令牌跨模块兼容性）。设计文档与修订报告中的自我评价（「已修复」「四层防线」「终态无残留」等）一律只作为审查对象，不作为证据。全部结论基于本人对源码的通读、独立控制流推演和 %TEMP% 下 node/bun 双运行时探针。未修改任何源码/测试/配置/设计文档。
>
> 落盘说明：审查者自身无文件写入能力，本文件由调度方（主 Agent）按其交付要求**原样保存**，未改动任何结论内容。

## 0. 工作区完整性

开工记录：分支 `feat/artifact-market`，HEAD `de848821c1aeeb001e0f96f74d6934c529e48dd7`，`git status --porcelain -uall` 85 行（19 modified + 66 untracked 展开，0 staged）。
结束核对：分支、HEAD、85 行 status 完全一致，**零差异**（本报告未落盘，见开头披露；探针临时目录 `%TEMP%/v21probe-node-*`、`%TEMP%/v21probe2-node-*`、`%TEMP%/v21probe-bun-*` 均由脚本自清理，无残留）。未执行任何 git 写操作。

## 1. 审查范围与基线

- 基线：调度方给定 HEAD `de84882` + 工作区未提交修改（19 M 含 cronTools.ts/entry.ts/cronRuns.ts，属 B1 批次未提交重构，为审查基线的一部分）。被审对象为 v2.1 设计文档（`AUTOMATION_LOCK_PROTOCOL_REDESIGN.md`）、修订报告（`..._V2_1_REVISION_REPORT.md`）、上轮 BLOCK 依据（`..._DELTA_REVIEW.md`）及真实源码。
- 风险评级：**高**——触及跨进程互斥/所有权语义、接管与恢复路径、无人值守调度（cron 触发锁）。按「高」执行：通用需求对照 + 令牌身份模型全量攻击 + RESTORE 链全量攻击 + 测试矩阵逐项 + 真实调用链必读。
- 未重复审查范围：第三轮与上轮 Delta 已定案的 F1 主链（RV/RV2）、门 C1-C4 主体、GATE、方案对比——本轮仅在其与 RS2/RS3、RL0-RL4 交界处复核。
- 设计文档行号引用核对：§9.2 所列 7 个调用点行号（cronTools.ts:165/:175、cronRuns.ts:157/:173、cronTools.ts:355/:370/:394、entry.ts:120/:131）与工作区实际源码逐一相符；`cronRunnerCallback` 类型（cronTools.ts:57）、唯一调用点（:378）、唯一注册点（entry.ts:114，agent/index.ts:28 仅 import 未调用）均核实。

## 2. P1-1 攻击：释放令牌（RL0-RL4）——结论：令牌身份模型成立；§9.2 移交清单发现一处不完备（见问题 P2-1）

### 2.1 核心序列推演（静态控制流/身份模型，不依赖 FS 语义）

`X acquire(token_X,U_X) → X release(token_X)（RL1 消费→RL2 匹配→RL3 unlink→RL4 清理）→ Y acquire(token_Y,U_Y) → X 迟到第二次 release(token_X)`：
- 同一引用：RL1 读 `state='consumed'` → no-op，到不了 RL2/RL3 → Y 的 holder 字节原样 → `Y release(token_Y)` 正常。**安全**。
- 对抗变体 1（令牌浅拷贝）：在第一次 release 前持有 token_X 的拷贝 `{...token_X}`——拷贝的 `state` 仍为 `'live'`，RL1 对拷贝放行并在拷贝上置位。但 RL2 读盘上 holder = U_Y ≠ U_X → WARN no-op。**文件系统仍安全**。此变体证明设计 §5.4-一.7 「任何一条单独成立即阻断反例」对防线 (i)(ii) 不严格成立（引用身份与同步状态机均被拷贝绕过），唯一对一切伪造/复制向量独立成立的是防线 (iii) uuid 绑定（128 位随机不可猜）。结论不变，措辞需修正（P3-1）。
- 对抗变体 2（从头伪造 token）：RL0 类型检查可通过，RL2 uuid 比对必拒。
- 对抗变体 3（跨 lockPath 复用）：release(token) 无路径参数，token.lockPath 创建时绑定；RL2 比对的是该路径的 holder uuid，异路径必拒。
- 对抗变体 4（RL2→RL3 µs 窗）：读匹配后、按路径 unlink 前，若发生完整接管并发布新 holder，可盲删后继者 holder——仅在「X 的 pid 被误判死 + X 恰在此窗释放」嵌套误判下可达，设计 §5.4-二.2 已如实披露，且 takeover 链本身要求 R1→RV2→R2→R3 全序列完成。维持披露级残余。
- state 同步消费与清理失败的分离：RL3 unlink 持续失败 → token 已 consumed → 同 token 重试 = no-op；残留 holder（自身 uuid/pid）由 RECOVER_DEAD 在 pid 判死后回收（§10-7）。状态不一致是**有意且披露的**，无重复清理风险。
- 旧令牌间接影响新令牌：v2.1 无共享可变注册表（单槽 Map 已废除），令牌与盘面的唯一交点是 RL2 uuid 比对——间接路径已穷举（上 4 变体）。

### 2.2 跨模块移交链核查（真实源码）

- `cronRunnerCallback` 全仓唯一调用点 cronTools.ts:378；唯一注册点 entry.ts:114。契约扩展（第 4 参）影响面受控。
- done/catch 双路径：entry.ts:118-132 现行代码 `done.then(onFulfilled→release, onRejected→release)` 双路径均已释放；v2.1 将两路径都改为消费 token（§9.2 #7），一致。
- 受理抛错：entry.ts:142 rethrow → cronTools.ts:380-382 catch → :394 就地释放。令牌未成功传递（handler 漏收第 4 参）→ T12 已锚定该错误形态。
- 受理成功后挂死 run → token 永不消费 → 锁持至进程重启：与现行语义相同，§9.2 已披露（B2 范围）。
- 工作区切换（entry.ts:517 重挂 runner）：v2.1 release(token) 绑定 token.lockPath，不依赖捕获的 root——切换安全。
- acquire 后释放前的**第四条退出路径**：cronTools.ts:358-359 fresh-dedup `continue` 未释放 ：355 取得的锁/令牌——§9.2 清单遗漏此出口（详见问题 P2-1）。

**P1-1 攻击结论**：令牌身份模型在 JS 语言语义层面成立，核心反例（intervening reacquire 下旧令牌删新锁）被确定性地阻断；上轮 P1-1 的修复声明**属实**。移交链清单有一处真实源码出口遗漏，属清单完备性缺陷而非身份模型缺陷。

## 3. P2-1 攻击：RESTORE-OK（RS1/RS2/RS3）——结论：成立；楔死边界如实且经探针证实为本质限制

### 3.1 v2.1 新主张的运行时实证（%TEMP%，NTFS，node v24.16.0 + bun 1.4.2 双一致）

| 主张 | 探针结果 | 证据等级 |
|---|---|---|
| link 两名 → stat ino/dev 相等（RS2 依据） | node: true/true/nlink=2；bun: true/true/nlink=2 | 运行时原语实测 |
| 不同文件 ino 相异（stat 可作区分） | true | 运行时实测 |
| unlink 硬链接一名 → 另一名数据完整（RS3 依据） | holder 名被删后内容仍完整可读（双运行时） | 运行时实测 |
| ghost reaping 阻断 rmdir（victim release 后 ENOTEMPTY） | ENOTEMPTY（双运行时） | 运行时实测（楔死机理单进程真实复现） |
| C2 清理后 rmdir 成功（恢复收敛） | ok（双运行时） | 运行时实测 |
| link→已存在 EEXIST 且 dst 原样 / mkdir EEXIST / rmdir ENOTEMPTY | EEXIST+原样 / EEXIST / ENOTEMPTY | 运行时实测（复核历史结论） |

边界：以上为单文件系统（NTFS）顺序语义；exFAT/FAT32/SMB 未测——设计 §6.2/§10-9 已声明 fail-closed 与不承诺，如实。

### 3.2 对抗推演（静态时序）

- **unlink 是否可能删到他人对象**：RS3 目标绑定本次恢复自建唯一名 `holder.reaping.<我的uuid>`（每次获取 128 位随机），协议无 glob；他人 holder/staged 名字模式不同，按名不可命中。**成立**。
- **RS2→RS3 之间 holder 名被替换的窗口**：协议内替换不可达——P3 link 对已存在名 EEXIST、rename-onto-existing 全局禁用、E2 只对 lockPath 本体为文件时 unlink。唯一例外 = 旧协议进程 rmSync 递归摧毁（混合版本窗口，§4.4/§10-12 已披露）。**成立**。
- **victim owner 并发 release**：C 在 RS1-RS3 间（µs），B 的 release 读到已复原 holder → 正常卸载 → RL4 rmdir 遇 reaping ENOTEMPTY → 留 GC；C 随后 RS3 清理 → 目录空。B 的 release 落在「R1 移走→RS1 复原」缺席窗 → RL2 有界重试（10ms×3）→ 仍缺 WARN 放弃 → 幻影 holder（§10-4 已披露，自愈边界=pid 退出）。**无双持、终态收敛**。
- **崩溃窗口**：R1 后 RS1 前 SIGKILL → dir={reaping(活 pid)}，holder 缺失 → 楔死；RS1 后 RS3 前 SIGKILL → dir={holder=U_B, reaping.<C>} → B 正常释放后 → dir={reaping(活 pid)} → 楔死。两者均属 §10-6/§7 表披露的残留家族，终态与自愈边界相同。**如实**。
- **「等待内容 pid 退出」之外是否存在可证明的协议内恢复**：我独立检验了两条可能的自愈构造并确认设计判断正确——(a) 自动删除活 pid reaping：reaping 是 victim holder 字节在盘上的唯一引用时，删除 = victim 在 CS 内失锁且释放落空 → 第三方可入 → **双持**（设计的否决理由成立）；(b) 自动 link 回 reaping（holder 缺失 + 内容 pid 活时复原）：与 §10-4 幻影 holder 同边界（pid 退出），无改善且新增在途误判面。故 pid 退出是该协议族（无 OS 句柄）的本质限制，设计「互斥未破 ≠ 能自愈、实际自愈常等价应用重启」的表述**诚实且准确**。

**P2-1 攻击结论**：RS2/RS3 修复设计成立，上轮 ghost reaping 主缺陷（RESTORE-OK 后无清理）已被真正关闭；失败/崩溃残留的楔死边界披露完整且经探针证实机理。

## 4. 测试矩阵逐项审查表（设计级——本轮无任何实现代码或新测试文件，矩阵仅存在于设计文档 §8.1/§8.2，与修订声明一致）

| 用例 | 并发屏障 | 故障注入 | 目录终态断言 | 所有权断言 | 能否区分对错实现 | 判定 |
|---|---|---|---|---|---|---|
| T-dup-release（重写） | 有（Y acquire 后屏障） | — | 有（holder=U_Y 字节 + 终态空） | 有（账本≤1） | 能（单槽 Map 实现会删 U_Y → 终态红） | 通过 |
| T-desync b（强化） | 有（RV 后屏障） | — | 有（{holder=U_B 原字节}无 reaping/session；B release 后=空） | 有 | 能（ghost reaping 残留即红——上轮 P3-3c 已补） | 通过 |
| T-desync c（新） | 有（RV 后双屏障） | — | 有（{holder=U_B} 无 reaping） | 有 | 能 | 通过，但脚本为顺序双恢复者，未覆盖 RS1-EEXIST 自然交错变体（P3-2） |
| T-release-reacquire（新） | 有（RL3 后屏障） | — | 有（{holder=Y}） | 有 | 能（双 live token / 交接双删均红） | 通过 |
| T-release-cleanup-fail（新） | — | 有（RL3 unlink 持续失败） | 有（{holder=Z}） | 有 | 能（「消费后残留不可回收」错误假设即红） | 通过 |
| T-restore-cleanup-failure（新） | — | 有（变体 a link 失败 / 变体 b RS3 失败） | 有（楔死态 + SIGKILL 后 {holder=新 owner}） | 有 | 能（「残留静默消失」假设即红） | 通过——诚实边界的关键回归防线 |
| T-restore-crash（新） | 有（R1 后屏障） | 有（SIGKILL） | 有（{holder=恢复者}） | 有 | 能（「楔死窗误判可接管」即红） | 通过 |

专项核查回答：①「只断言无双持、漏 ghost reaping」——T-desync b 的终态断言已补（v2.1 修复属实），不再存在该形态；②「只覆盖理想顺序、漏跨模块移交失败」——T12 锚定 token 穿线断裂 + T-release-cleanup-fail 覆盖移交后残留回收；受理抛错的就地释放路径（#6）由 T12 组合入口覆盖；③fresh-dedup 退出（cronTools.ts:359）在矩阵中**无任何用例**（归入 P2-1 修复要求）。现有测试（tests/cronB1Reliability.test.ts、tests/cronMultiInstance.test.ts）均针对 B1 现行协议，无一覆盖 ：359 退出。

## 5. 证据等级标注

| 结论 | 等级 |
|---|---|
| 令牌身份模型四防线分析 + 核心序列安全 | 静态控制流/身份模型推演（JS 语言语义，无 FS 依赖）；置信度：确定 |
| P2-1'（:359 退出遗漏 + 既有泄漏） | 静态控制流（真实源码逐行）+ 可达性分析（跨实例 runNow 窗口）；未做双实例运行时复现（需两实例+时序构造）——静态推断，置信度高 |
| RS2 stat ino/dev / RS3 删名不删数据 / 楔死机理与收敛 | Node+Bun 运行时原语实测（本人独立，NTFS/顺序语义）；不外推平台普遍性 |
| RS1-EEXIST 交错、victim 并发 release 等并发序列 | 静态时序推演 + 上述原语实测支撑；无全协议并发复现（实现尚不存在） |
| Electron 内置 Node 语义 | 未实测（设计已标为 Phase 0 门槛，本轮不重复执行） |

## 6. 问题清单

### P2-1 触发锁所有权生命周期存在第四条退出路径（cronTools.ts:358-359）既泄漏锁，v2.1 §9.2 线程化清单未收录

1. **标题**：如上。
2. **严重度**：P2（特定条件触发的可用性缺陷 + 迁移清单完备性缺陷；不动摇令牌身份模型）。
3. **位置**：真实源码 `src/main/agent/tools/cronTools.ts:355-359`（泄漏本体）；设计文档 §9.2 表（清单遗漏）、§9.2「全部调用点经验证为单次释放纪律……线程化不改变任何逻辑分支」（不完备声明）。
4. **触发条件**：checkAndFire 在 :355 取得触发锁后，:359 的 fresh-dedup `continue` 不经任何释放即跳出。可达窗口 = 本进程 :347 loadCrons 与 :358 重读之间为同步段，同进程写入无法插入；跨进程写入方唯一 = **另一 app 实例 host 的 `cron.runNow` 记账（entry.ts:501-505，不持触发锁）**恰落在该同步窗内。多实例同工作区 + 手动立即执行即构成现实触发（这正是触发锁要防的多实例场景）。泄漏后果：holder pid = 泄漏进程（长期存活）→ 同进程自拒、他进程判活拒绝 → 该 cronId 在两实例全部停发，直至泄漏进程退出。
5. **预期 vs 实际**：预期（§9.2 清单语义）——触发锁自 ：355 取得后只有三条出路（:370 孤儿释放 / 受理成功移交 entry.ts / :394 受理失败释放）。实际——存在第四条出路（:359）使锁/令牌永久滞留。v2.1 按 §9.2 实施时该出口的 token 被静默丢弃，缺陷原样带入新协议。
6. **影响范围**：多实例场景下单 cronId 调度停摆至进程退出；B1 既有基线缺陷（非本轮引入），但 §9.2 作为 Phase 1 实施规格必须收录该出口，否则重写时原样固化。
7. **源码证据**：`cronTools.ts:355 if (!acquireCronFireLock(...)) continue` → `:358 const freshEntry = loadCrons(...)` → `:359 if (...< 55_000) continue`（无 release）；对照 ：370、:394 均有释放。§9.2 表仅列 :355/:370/:394/entry.ts:120/:131 五行 + :165/:175/:157/:173。
8. **复现/验证方式**：静态控制流逐行（确定）；实施轮最小复现 = 双 worker，A 做 checkAndFire 同步窗内由 B runNow 写 lastFiredAt，断言 A 释放后锁目录存在且 pid=A（现状代码必红）。
9. **判断依据**：真实源码调用链事实（①层事实 + ②层技术必要条件：令牌线程化的移交清单必须穷举所有权出口，否则 P1-1 修复的迁移声明不完备）。上轮 Delta Review §6 的「单次释放纪律」核查同样漏过此出口，误差延续。

### P3-1 §5.4-一.7「四防线任何一条单独成立即阻断反例」表述过强

1. 标题：如上。2. 严重度：P3。3. 位置：设计 §5.4-一.7、修订报告 §2/§6-1。4. 触发条件：令牌被浅拷贝（未来经 structuredClone/IPC 传递，或调用方展开对象）后重复 release——防线 (i) 引用身份与 (ii) 同步状态机均被绕过（拷贝自带 `state:'live'`）。5. 预期 vs 实际：预期「任一防线独立充分」；实际仅 (iii) uuid 绑定对一切向量独立成立。6. 影响：无现实损害（RL2 兜底），但若实施者据该句依赖 (i)/(ii)（如引入会克隆令牌的传递方式）将失去其自以为有的防线。7. 证据：RL1 语义（§4.3）+ JS 对象拷贝语义。8. 验证：静态。9. 依据：③层审查者加固建议——修复方向：改述为「(iii) 为唯一独立普遍防线，(i)(ii)(iv) 为纵深」，并注明令牌不得跨上下文克隆。

### P3-2 测试矩阵缺 RS1-EEXIST 自然交错变体

1. 标题：如上。2. 严重度：P3。3. 位置：设计 §8.2 T-desync c。4. 触发条件：C、D 双深停顿恢复者在 RESTORE 段交错（双方 R1 完成后先后 RS1）→ 后者 EEXIST 保留活 pid reaping → victim release 后楔死（§10-6 家族的自然竞态形态）。5. 预期 vs 实际：T-desync c 为顺序剧本（D 的 R1 在 C 复原之后，EEXIST 永不触发）；该形态目前仅由故障注入变体（T-restore-cleanup-failure a/b）覆盖等价终态。6. 影响：RS1-EEXIST 分支的自然竞态回归无直接防线。7. 证据：§4.3 RS1 EEXIST 分支 + §8.2 脚本顺序。8. 验证：静态。9. 依据：③层加固建议——补一条交错屏障变体即可。

（无 P0、无新 P1。）

## 7. 最终裁定

**CONDITIONAL PASS。**

理由：本轮两项被审核心增量均成立——①P1-1 的调用者作用域释放令牌模型在静态身份模型层面确定性成立（核心反例被 RL1 同引用消费 + RL2 uuid 绑定双重阻断，且不依赖 FS 语义）；②P2-1 的 RS2/RS3 修复成立，v2.1 新主张（stat ino/dev 同体、unlink 删名不删数据、清理收敛）经本人 node+bun 独立探针证实，失败/崩溃残留的楔死边界披露诚实且经证实为该协议族的本质限制（「等待内容 pid 退出」之外不存在可证明的协议内恢复，且设计对「为何不可自动删除/复原改善有限」的解释经我独立检验成立）。两者均不存在「无法证明的缺口」，故不 BLOCK。

放行条件（Phase 1 实施前必须完成，均为设计级小修）：
1. §9.2 线程化清单补入第四条出口：cronTools.ts:358-359 fresh-dedup `continue` 必须显式处理（释放令牌或重构退出），并同步修订「单次释放纪律」核查声明（该遗漏同时存在于上轮 Delta Review §6）；
2. 测试矩阵补对应用例（双 worker 构造 ：359 退出 + 泄漏后所有权断言）；
3. （建议）§5.4-一.7 防线独立性措辞修正（P3-1）、T-desync c 补 RS1-EEXIST 交错变体（P3-2）。

B1 基线的 ：359 泄漏本体虽非本轮引入，实施轮线程化时应一并修复。

## 8. git 状态前后对比

| 项 | 开工 | 结束 |
|---|---|---|
| 分支 | feat/artifact-market | 未变 |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | 未变 |
| `git status --porcelain -uall` | 85 行（19 M + 66 untracked，0 staged） | 85 行，逐项一致，**零差异** |

唯一预期新增文件（本报告的 md）因审查者无写入能力未创建——这是与任务交付要求的唯一偏差，已在开头如实披露；仓库内无任何其他改动。
