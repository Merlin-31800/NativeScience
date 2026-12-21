# 锁协议重设计 v2 设计级 Delta 复审报告（2026-11-05）

> 独立 Pre-PR Reviewer 执行。第三轮 BLOCK 之后的设计级复审，范围严格限定为 v2 Delta（F1–F4 + 测试矩阵 + 源码兼容性）。纯设计审查：未修改任何业务源码/测试/配置/设计方案；唯一写入本报告。审查过程在 `%TEMP%/deltareview-probe/`（仓库外）运行了独立 FS 原语探针；仓库内全程只读。

---

## 1. 审查基线与工作区完整性

| 项 | 开工记录 | 结束核对 |
|---|---|---|
| 分支 | feat/artifact-market | 未变 |
| HEAD | de848821c1aeeb001e0f96f74d6934c529e48dd7 | 未变（与 v2 设计文档声明、第二/三轮审查基线一致） |
| git status --porcelain | 37 行（staged 0 / unstaged 19 / untracked 条目 18，目录折叠计数） | 37 行（本报告位于本就未跟踪的 docs/engineering/ 目录内，折叠计数不变；defense 目录内文件数 15→16） |
| 被审对象 | docs/engineering/defense/AUTOMATION_LOCK_PROTOCOL_REDESIGN.md（59,497 bytes，mtime 2026-11-05 02:10，v2） | 未被本轮触碰 |
| 修订报告 | AUTOMATION_LOCK_PROTOCOL_REVISION_REPORT.md（16,837 bytes，02:11） | 未被触碰 |
| 第三轮审查 | AUTOMATION_LOCK_PROTOCOL_REVIEW.md（31,466 bytes，01:43） | 未被触碰 |

三份材料均已全文通读；修订报告 §9 自评表仅作定位索引，不作为证据。

## 2. 审查范围与未覆盖范围

已审（Delta 范围）：
- F1：RV → R1 → RV2 → RESTORE 恢复证据链全分支（含失步/深停顿/并发双成功/RESTORE 三分支/R1 后崩溃变体）；
- F2/F3：清理准入门 C1–C4、release RL0–RL4（含 Map 先消费后验证的 6 组对抗推演）；
- F4：PID 假活、可观测性、恢复停摆语义、无告警不可自愈态排查；
- 测试矩阵：T-desync a/b、T6b、T-dup-release、T-retry-exhaust、T-gate、T-obs、T14、账本重放口径；
- 源码调用链：cronTools.ts 锁段/checkAndFire、cronRuns.ts、entry.ts cronRegister 与 cron.runNow、index.ts UI 写者，全仓 grep 锁路径直接操作方。

未覆盖（如实声明）：
- 未重审第三轮已定案的 B1 历史问题与方案 A–E 对比细节（第三轮已认可部分不重复）；
- Electron 内置 Node 的探针仍未实测（v2 已如实标注为 Phase 0 前置，本轮不重复执行）；
- POSIX/exFAT/SMB 卷语义不在承诺范围（v2 §10-11 已披露）；
- 未做多进程全协议复现（实现尚不存在，本轮为设计审查；关键反例为静态时序推演 + 已实测原语语义支撑，见 §9）；
- 我方探针的多轮连续运行受本机执行沙箱限制（首轮后子进程静默退出，机制未查明），有效样本为 3 个单轮运行 + 设计方/第三轮各自的 100 轮双进程探针（三方结论方向一致）。

---

## 3. F1–F4 逐项结论

### F1（RV → R1 → RV2 → RESTORE 恢复证据链）——互斥方向成立；RESTORE aftermath 存在新缺陷（见 P2-1）

逐步核验结果：
- 主交错（E1 后停顿）：C 恢复先执行 RV，重读 holder ≠ 快照 S → 放弃回 EVALUATE。R1 不执行。关闭。
- 深停顿变体（RV 后、R1 前停顿）：C 的 R1 移走 B 的活 holder(U_B) → RV2 逐字节比对 ≠ S → 进 RESTORE，R2/R3 不可达。RESTORE link OK 复原发布名（link=追加硬链接名，inode 内容不受撕裂读影响）→ CRITICAL 日志 → C 放弃。窗口内目录={reaping} 非空 + mtime 新鲜 → 第三方被 E2 fresh/H2 ENOTEMPTY/mkdir EEXIST 三重阻断。B 全程无感、字节无损。
- 多恢复者并发 R1 双成功（探针三方一致：双成功为常态）：各自 RV2 相等（同一死 holder）→ R2 互相 ENOENT 容忍（门内）→ R3 rmdir 竞争恰一人 → L2 mkdir 竞争恰一胜者 → GATE → 恰一 owner。
- RV2 读到撕裂内容：我方探针实测到该现象（双成功轮次中一个 dst 瞬时只读到 10/208 字节）。协议处理=RESTORE（link 硬链接在盘完整内容）→ 回 EVALUATE 重走，无害——与设计 §4.2 末行及 RV2 注释的自我预期一致。注意：§5.2 场景 5「各得内容相等的 reaping 副本或 ENOENT」的枚举漏了这第三种子情形（副本在盘完整但瞬时撕裂读→走 RESTORE 误复原→重走），协议行为安全，仅文本枚举不全（P3-4）。
- RV2 ≠ 快照时是否必然能恢复原 holder：link 持续失败（如 EPERM）时发布名缺席，但原 holder 内容仍在 reaping.<C>（门 C2 以 pid 活保护）；直到该 pid 判死后 C2 删除、目录可重建——内容不丢失，恢复收敛。
- RESTORE 后双 reaping/重复清理：双深停顿恢复者各得 U_B 副本 → 先者 RESTORE OK、后者 EEXIST（保留）→ 无内容丢失（多余硬链接仅 pin inode）；但遗留物导致 P2-1 楔死态。
- RESTORE 失败后他人误删残留：C2 谓词（可读 + pid 判死）保证活 pid 残留不被删。
- R2/R3 绕过证据链的可达路径：R2 仅从 RV2 相等分支可达；R2 内对他人对象的清理逐对象过门；R3 仅空目录；C4 通道穷举（release RL3 / R1 / E2 文件迁移）在伪代码层完整，无第四通道。
- RV2 ENOENT（reaping-gone）推演：「清理者已验证 pid 判死」的前提在 C2 谓词下成立（活内容不可清），仅 pid 误判残余（§10-1a，已披露）可破。

结论：F1 的核心修复（RV+RV2+RESTORE，破坏步骤仅证据闭合后可达）在「探针语义成立」前提下闭合了第三轮 F1 的可证明双持路径。但 RESTORE 的 aftermath（遗留 reaping）引入一个新的不可自愈楔死态（P2-1），且 §7 表/§5.4-二.1 对该状态的自愈边界描述不实——不推翻互斥结论，但打破「后果有界」承诺的完整性。

### F2（清理准入门 C1–C4）
- C1 严格限自有 uuid/session；
- C2：谓词方向正确（不可读不删、活 pid 不删），但有盲区——「内容 pid 活」的 reaping 在 owner 已正常释放后永久不可删，反成楔死源（P2-1）；永久不可读 reaping 阻断恢复已由修订报告 §5 披露（设计文档正文未写，小）；
- C3：mtime 年龄门成立；目录 mtime 论证（P1–P3 期间 H1 不可达）经核验成立；时钟回拨=保守方向；
- C4：holder 移除通道穷举=release/R1/E2 文件迁移，伪代码层完备；「实现层 helper 集中 + 测试断言调用点枚举」属 Phase 1 承诺，设计层可接受。

### F3（release RL0–RL4）
- RL1 先消费后验证对「无 intervening reacquire 的双重/迟到释放」有效；
- RL2 即刻复读、ENOENT 有界重试（等竞态 RESTORE）、不匹配绝不删；RL2→RL3 盲 unlink 窗仅 pid 假死嵌套误判可达，披露属实（§10-1a 放大器）；
- RL3/RL4 错误路径（ENOENT 重试/EPERM ERROR 日志/ENOTEMPTY 留 GC）推演成立；
- 但 RL0/RL1 的身份机制在 intervening reacquire 场景下不成立——F3 修复的核心声明为假（P1-1，见 §7）。这正是第三轮 §5-C3 点名的场景（「同 lockPath 再获取（Map=U_Y）→ 迟到 release 传入 U_Y」），第三轮的处方（release 后清除 Map）是必要非充分条件，v2 照方抓药并宣称治愈，实际未治愈。
- 同进程不同 run 交错、并发 release（单线程同步 FS，无中途交错）、ENOENT/EEXIST/EPERM/不可解析 holder 各分支：除 P1-1 外推演成立。
- 释放失败后身份丢失（Map 已消费而 unlink 未成）→ 后续 release 永久 no-op → 幻影 holder/遗留 holder 至进程退出——§10-4 已披露（自愈边界=进程退出，如实）。

### F4（PID 假活与可观测性）
- 假活（pid 复用 → 恢复无限期阻断）双向披露，分锁后果（触发锁停发/注册表写拒绝/丢失败计数）列明；
- INFO[cron-lock.holder-alive] 限频日志含 pid/ageMs：age 增长可区分长期阻塞与瞬态占用；「暂停 vs 假活不可原理性区分」已如实声明；
- 否决注册表心跳交叉验证的理由（暂停进程心跳过期 → 破坏暂停安全）经核验成立；
- 可观测性未被误当恢复能力：日志先行、B2 租约列为正解、方案 C 保留为根治方向，未越界；
- 「无法自愈又无告警」排查：假活态有 INFO 限频日志 + WARN 链；P2-1 楔死态有 WARN[acquire-exhausted] 但设计未承认其存在、无人工恢复路径文档、自愈边界被误述为「待 RESTORE 复原」——是本轮唯一命中的该类状态。

---

## 4. 关键竞态时序推演（逐项）

### 推演 A（P1-1 主证据）：release Map 在 intervening reacquire 下删除活锁

前提：同进程、同 lockPath。按 v2 §4.3 伪代码逐行执行：

| 步 | 操作 | Map 状态 | 盘上 holder |
|---|---|---|---|
| 1 | run X acquire → GATE 通过，Map.set(lockPath, U_X) | {U_X} | U_X |
| 2 | run X release：RL0 get=U_X → RL1 delete → RL2 匹配 → RL3 unlink → RL4 清理 | {} | 无 |
| 3 | run Y acquire(U_Y) → GATE，Map.set(lockPath, U_Y) | {U_Y} | U_Y（Y 在 CS） |
| 4 | X 的迟到第二次 release：RL0 get=U_Y（非空！）→ RL1 delete U_Y → RL2 读 holder=U_Y 匹配 → RL3 unlink(U_Y) 成功 → RL4 rmdir | {} | 无（Y 仍在 CS，锁已没了） |
| 5 | 第三实例 acquire：L2 mkdir OK → 发布 → 进 CS | — | — → 进程内双开 |

RL1 注释自证的「场景：……run Y acquire(U_Y)（Map=U_Y）→ X 的迟到第二次 release → Map 已空 → no-op」内部自相矛盾：前一句刚写 Map=U_Y，后一句断言 Map 已空。伪代码语义下步骤 4 必然命中 U_Y 并删除之。I6 后半句「同进程重复/迟到 release 因 Map 已空而静默无害」同理为假。T-dup-release 的断言（第二次 release no-op；U2 holder 字节原样）按该伪代码实现必然失败——规格与自定测试互相矛盾，二者必改其一。

根因：包装签名不变（release 无 uuid 参数）+ 单槽 Map&lt;lockPath, uuid&gt; 无法区分调用者。跨 run 防护需要调用者作用域的释放令牌（如 acquire 内部返回释放句柄、checkAndFire→entry 的所有权移交路径串带该句柄），导出的 cron 级函数签名仍可不变。

现实可达性：当前上层维持单次释放纪律（已核实：cronTools.ts:370/:394 的释放分支不创建 run；entry.ts:120/:131 由 promise settle 互斥）——今天不产生实际双开。但设计目标 6 的本意就是模块级防御，v2 声称已修复而实际没有，且把不成立的推演写成了协议注释与 I6 不变量。

### 推演 B（P2-1 主证据）：RESTORE-OK 遗留 reaping → 锁目录楔死至受害进程退出

前提：F1 深停顿变体命中（第三轮已判定该停顿现实可发生）。

| 步 | 操作 | 目录状态 |
|---|---|---|
| 1 | 旧 holder(U_S, pid 死)；B、C 各持快照 S；C 深停顿于 RV 后 | {holder(U_S)} |
| 2 | B: RV 通过→R1→RV2 通过→R2→R3→mkdir→P1-P3→GATE→进 CS | {holder(U_B)} |
| 3 | C 恢复：R1 rename(holder U_B → reaping.<C>) OK；RV2: U_B ≠ S → RESTORE | {reaping.<C>=U_B} |
| 4 | C: RESTORE link(reaping.<C> → holder) OK（发布名缺席）→ CRITICAL → continue loop（reaping.<C> 未删：C1 只覆盖内容===S 的 own reaping，此物内容=U_B≠S；C2 要求 pid 判死） | {holder=U_B, reaping.<C>=U_B（同 inode 硬链接）} |
| 5 | B run 结束正常 release：RL2 匹配 U_B → RL3 unlink(holder) OK（inode 仍被 reaping.<C> 引用）→ RL4 rmdir → ENOTEMPTY → 「留给恢复 GC」 | {reaping.<C>=U_B（pid=B 活）} |
| 6 | 任何后续获取者：E1 holder ENOENT → E2 mtime 新鲜→false；>5s 后 H1：C2 读 reaping.<C>，pid=B 活→跳过 → H2 rmdir ENOTEMPTY → continue → RETRY_BUDGET 耗尽 → false + WARN | 楔死 |
| 7 | 自愈边界 = B 的进程退出（pid 判死后 C2 才可删 reaping → rmdir → 重建） | — |

后果：触发锁=该 cronId 每分钟静默 skip（调度进程即 B 本身，只要 app 不重启就永活）；注册表锁=双进程全部 crons.json 写失败（UI 报「稍后重试」、记账/失败计数丢失）直至 B 进程（host 或 main）退出。无人双持（互斥未破），但这是设计文本不承认的永久态：§7 表称该停摆「待 RESTORE 复原或 owner 死亡」——步骤 4 中 RESTORE 已完成、步骤 5 中 owner 已正常释放，两个条件都不再会到来；§5.4-二.1 把窗口内次生后果枚举为「holder 短暂缺席、幻影 holder」，遗漏了此长期楔死态。

同族变体（同一缺陷，不单列）：
- RESTORE EEXIST 分支（双深停顿恢复者 C、D 各移走同一活 U_B，先后 RESTORE，后者 EEXIST 保留 reaping）→ B 释放后遗留双 ghost → 同楔死；
- RESTORE「其他错/持续失败」分支（显式「保留 reaping」）→ 同楔死；
- C 在 R1 之后、RESTORE 之前崩溃/被 SIGKILL（复原机会永久丢失）→ 发布名缺席 + reaping 含活 pid → 同楔死，且此变体无任何代码分支可修，属协议固有代价，必须如实入 §10。

### 推演 C：RESTORE 执行期间的第三方/发布者/release（任务 A.4）
- 第三恢复者：E2 fresh→false / H1 C2 跳过 / H2 ENOTEMPTY → 阻断；
- 发布者：L2 mkdir 对现存目录 EEXIST，不可能发布；
- release：RL2 ENOENT → 有界重试等待复原 → 复原后正常释放；重试仍败 → WARN 放弃 → 幻影 holder（§10-4 已披露，可用性）。

### 推演 D：R1 后 C 崩溃 + B 在 CS（任务 A.1/A.2 补充）
- 与推演 B 步骤 3 后 C 被 SIGKILL 等价：互斥不破（B 保护于 C2/ENOTEMPTY），后果=P2-1 家族楔死。B 的释放读 ENOENT 重试后 WARN 放弃，所有权意图终止，盘上无 holder 名。全目录恢复收敛点=B 进程退出。

---

## 5. 测试矩阵有效性评价

- T-desync a/b 能否稳定触发目标竞态：能。步骤级导出（evaluate 含快照 / RV / R1 / RV2 / RESTORE）+ 文件屏障为确定性构造；变体 b 直接对应推演 B 步骤 1–4。基建可行性已核实（现 tests/cronB1InstanceWorker.ts 的文件屏障 + spawn + 剧本模式可直接复用）。
- 测试与生产组合入口脱节：已要求双层执行（组合入口 + 步骤剧本），T1/T2 及行为类覆盖组合层接线。T-desync 依赖剧本属必要（组合入口无法在步骤间插屏障），可接受。
- RESTORE 失败 / release 并发 / 清理与发布交错覆盖：清理×发布=T6b（新鲜/老化两变体）；release=T-dup-release/T7；RESTORE 失败（link 持续败/EEXIST）无用例；双深停顿恢复者（推演 B 的 EEXIST 变体）无用例；T-desync b 未断言 RESTORE 之后的目录残留状态——按现伪代码该测试会「通过」同时放过 ghost reaping（恰掩盖 P2-1），必须补断言（RESTORE-OK 后目录应只含 holder；任何分支后不得残留「含活 pid 的 reaping 且目录无 holder」的组合）。
- 账本重放算法：崩溃敞口按「结束时 pid 存活」关账、死者关账于下一他者 enter——推演成立，不掩盖真实重叠（两个存活 pid 的重叠必然保持敞口→断言失败）。pid 复用会把死者误判为活→假红（保守方向，可接受，建议测试注明）。
- SIGKILL/暂停/PID 存活区分：SIGKILL=崩溃敞口（关账规则）、暂停=活 pid 判活（T9）、复用=假活（T-obs）——三者构造上可区分。
- T14 Electron「未实测」是否被设为门槛：是——§6.2 明确标注当前证据等级「仅由同 libuv 家族推断，未实测」，Phase 0 第一项即 T14 三运行时固化（不得默认通过，设计文本已如此处理）。
- T-retry-exhaust/T-gate/T-obs：剧本可构造（T-retry-exhaust 需对抗 worker 制造持续 continue-loop 态，可行）；断言含日志与无残留检查。

结论：矩阵方向正确、基建可行、F1 主回归（T-desync）设计到位；缺口=P3-3 所列四项，其中「RESTORE 后目录终态断言缺失」必须补入放行前置（它同时是 P2-1 的回归防线）。

## 6. 源码调用链兼容性

- 四个包装器（cronTools.ts:199-216）签名不变；全部锁操作经 acquirePidLockDir/takeoverPidLockDir/releasePidLockDir（:231-288），与设计 §1 引用一致（行号逐条核对相符）。
- 全部调用点核实（grep 全 src，无遗漏）：updateCrons（cronTools:164-177；调用方 index.ts:668/:682 UI 写、cronTools:365/:386 孤儿与记账、entry.ts:501 runNow 记账、cronTools:447/:495/:525 工具写）；checkAndFire :355/:370/:394；entry cronRegister :120/:131；recordFailureStreak（cronRuns:157/:173）。设计文档「7 个写者/持有者调用点」与实际吻合（runNow 指记账路径；手动 cron.runNow 不取触发锁，只走注册表记账——与「触发锁所有权移交宿主收割释放」的现行语义一致）。零改动前提成立。
- 锁路径无其他直接操作方：grep 确认唯一相似物为 MemoryHousekeeping 的 .consolidate-lock（memory 目录、独立文件锁协议、与 cron 锁目录无交集）。
- saveCrons 无锁外写者（全部经 updateCrons / recordFailureStreak 锁内）。
- Map 生命周期 vs 真实路径：fire 锁所有权转移（checkAndFire 受理 → entry.ts 异步收割释放）同进程，Map 可达；异步 run 期间 Map 条目存活；异常退出 Map 随进程消失、盘上 holder 为真值。结构性短板=P1-1（单槽无调用者身份）。
- 旧 holder schema（B1 无 uuid）：evaluate 按 pid 判活照常；release 的 pid 迁移窗口实际不可达（升级全量重启 → 新 pid），无害；lockPath 为文件的 E2 迁移与现码 :250 注释意图一致。混合版本窗口（§4.4/§10-10）披露 + 单机同安装升级重启论证成立。
- 现码 HOLDER_RECOVER_MS=5000（cronTools.ts:220）与设计 RECOVER_MS 语义衔接。

---

## 7. 新发现问题清单

### P1-1 release 身份 Map 的「先消费后验证」在 intervening reacquire 场景下不成立——F3 修复核心声明为假
1. 标题：如上。
2. 严重度：P1（本轮 delta 主对象之一的核心所有权语义错误；§11 准入条件 2 实质未达成）。
3. 位置：设计文档 §4.3 release RL0/RL1（:213-218，尤其 :216-218 场景注释）、§5.1 I6 后半句（:292）、§8.2 T-dup-release（:444）、修订报告 §2/§3-F3/§9-条件 2。
4. 触发条件：同进程、同 lockPath，第一次 release 之后、迟到/重复的第二次 release 之前，发生了新的成功 acquire（Map 被 U_Y 覆写）。当前生产代码单次释放纪律下不可达（§6 已核实），但目标 6 本意即模块级防御。
5. 预期 vs 实际：预期（RL1 注释与 I6）——迟到 release 读到空 Map，no-op，「U_Y 永不可能被 X 的 release 触达」。实际（按伪代码逐步，推演 A）——RL0 get=U_Y → RL1 消费 → RL2 匹配 → RL3 unlink 删除 Y 的活 holder，Y 在 CS 内失锁，第三者可入 → 进程内双开。
6. 影响范围：触发锁=同 cronId 同进程重复受理；注册表锁=同进程 RMW 互斥失效。今天不可达（上层纪律），属「修复声明不成立」而非活缺陷；但 Phase 1 若照伪代码实现，即把缺陷固化进模块。
7. 源码证据（设计文本引用）：RL1「Map.delete(lockPath) # 先消费后验证：同进程双重 release 永不命中后续获取者的锁」+ 注释「run Y acquire(U_Y)（Map=U_Y）→ X 的迟到第二次 release → Map 已空 → no-op」——两句自相矛盾；I6「因 Map 已空而静默无害」同源；T-dup-release 断言「第二次 release no-op；U2 的 holder 字节原样」与算法输出矛盾。
8. 复现/验证方式：静态确定性推演（推演 A 表，纯控制流，不依赖任何 FS 语义）；实施轮 T-dup-release 按组合入口执行即复现（预测：U2 holder 被删，断言红）。
9. 判断依据：调用链事实 + 技术必要条件（②层：单槽 Map 键为 lockPath、值单值，release 无调用者身份参数，跨 run 防护在数学上不可达；需调用者作用域令牌）。判定标准与第三轮 §5-C3 一致——该轮已点名同一场景，其处方（清除 Map）必要不充分，v2 落实处方却宣称关闭场景，属证明缺口。

### P2-1 RESTORE 遗留 reaping（含活 pid 内容）在 C1–C4 下不可删除 → 锁目录楔死至受害进程退出；设计文本自愈边界描述不实
1. 标题：如上。
2. 严重度：P2（特定条件下触发；不破互斥；后果为长周期可用性停摆且设计未承认、无人工恢复路径文档）。
3. 位置：设计文档 §4.3 RESTORE（:185-192，OK 分支无自身 reaping 清理）、§4.5 C1/C2（:246-252）、§4.3 RL4「留给恢复 GC」（:231-232）、§7 表 reaping 行（:411）、§5.4-二.1（:363）、§10-4（:481）。
4. 触发条件：F1 深停顿变体命中（µs 级，现实可发生——第三轮判定）+ 受害 owner 之后正常 release；或 RESTORE EEXIST/持续失败分支；或恢复者在 R1 后 RESTORE 前崩溃。
5. 预期 vs 实际：预期（§7 表）——reaping 活 pid 停摆「待 RESTORE 复原或 owner 死亡」解除。实际（推演 B）——RESTORE 已完成、owner 已正常释放后，ghost reaping 仍以「内容 pid 活」被 C2 永久豁免、以「非空」永久阻断 rmdir，锁目录在无 holder、无 owner 状态下不可获取、不可删除、不可重建，直至受害进程退出；触发锁停发/注册表全写失败跨进程持续。
6. 影响范围：该 cronId 触发停摆（调度进程通常即受害进程，自愈=应用重启）；注册表锁=双进程全部 crons.json 写失败、失败计数丢失。互斥不破（无人持有）。
7. 源码证据（设计文本引用）：RESTORE-OK「link OK → CRITICAL → continue loop」无 reaping 清理；C1 第二条限定「内容经 RV2 逐字节比对等于自己快照……（已证实判死）」不覆盖内容≠S 的 own reaping；C2「pid 活 → 跳过」；RL4「ENOTEMPTY → 留给恢复 GC」所指 GC 恰是不可删它的 C2；RL3 注释「GC 将在我的 pid 判死后按门 C2 回收」门引用失准（C2 不含 holder 本体，死 pid holder 实由 RECOVER_DEAD 主链回收）。
8. 复现/验证方式：静态时序推演（推演 B 表，逐步 FS 状态），原语前提（link 增名、unlink 单名、rmdir ENOTEMPTY、mkdir EEXIST、reaping 读内容判 pid）均为双运行时已实测一致语义；实施轮最小复现=T-desync b 之后追加「B release → 第三者 acquire」两步，预测 acquire 永假且目录滞留 reaping。
9. 判断依据：调用链事实 + 技术必要条件（②层：硬链接/unlink/rmdir 语义 + 门谓词组合的确定性后果）。修复方向（设计级，不由审查者实施）：RESTORE-OK 分支补「unlink 自身 reaping」（硬链接下安全）；EEXIST/失败分支与崩溃变体的自愈边界如实入 §10，或引入以「发布名 holder 存在且内容一致」为谓词的 reaping GC 规则。

### P3-1 RL4 伪代码用 unlink 作用于目录（.session.<uuid> 是目录）
位置 §4.3 RL4（:231）。unlink 对目录在 Windows 返回 EPERM、POSIX EISDIR（静态推断，标准语义；我方探针的 unlink-on-dir 断言未执行到）。实施必须 rmdir/递归删。文本级笔误，实施轮必撞。

### P3-2 RL3 注释门引用失准
「GC 将在我的 pid 判死后按门 C2 回收」——C2 覆盖 reaping.*，不含 holder 本体；死 pid holder 由 RECOVER_DEAD 主链回收（可达，无功能缺口）。随 P1-1/P2-1 修订一并更正。

### P3-3 测试矩阵缺口（四项）
(a) 无「双深停顿恢复者」用例（推演 B 的 EEXIST 变体回归防线）；(b) 无 RESTORE link 持续失败分支用例；(c) T-desync b 缺 RESTORE 后目录终态断言（现设计下会通过并放过 ghost reaping——必须作为放行前置补入，与 P2-1 绑定）；(d) T14 Electron 保持「实施轮执行项」定位（已达标，此项为确认非缺口）。

### P3-4 场景 5 枚举漏撕裂读子情形
§5.2 场景 5「各得内容相等的 reaping 副本或 ENOENT」未列第三种实测结果（副本在盘完整、RV2 瞬时撕裂读 → RESTORE 误复原 → 回 EVALUATE 重走）。协议行为安全（§4.2 末行已覆盖撕裂读总则），仅枚举不全。

（无 P0。）

## 8. 与第三轮 §11 六项准入条件逐项对照

| # | 条件 | v2 落点 | 本复审结论 |
|---|---|---|---|
| 1 | R1 前置复验+后验验证+违配恢复；残余窗口如实披露；§5.3 改写 | §4.3 RV/RV2/RESTORE；§5.4-二.1；§10-3；§5.3；§3 方案 A 界线段 | 机制成立（F1 主交错与深停顿变体均闭合，破坏步骤仅证据闭合后可达）。但 RESTORE aftermath 引入 P2-1，且 §7/§5.4-二.1 对该后果的自愈边界描述不实——部分达成，需补 |
| 2 | 清理与 release 作用域收敛（年龄/判死限定；release 限自有 uuid；unlink 前复读；Map 清除语义入伪代码） | §4.5 C1-C4；§4.3 RL0-RL4 | C1/C3/C4 达成；C2 有 P2-1 盲区；Map 语义已入伪代码但为错（P1-1）——未达成 |
| 3 | 更正证明文本（场景 2/5/6、§5.3、§7 表、§10.1；残余拆三项） | §5.2/5.3/5.4/§7/§10 | 达成（I6 后半句不实声明归入条件 2；场景 5 枚举小漏=P3-4） |
| 4 | 补测试（T-desync 放行前置；账本口径先定义） | §8.1/§8.2 | 主体达成；缺 P3-3(a)(b)(c)，其中 (c) 应升格为放行前置 |
| 5 | CS 入口复验必选；恢复阻塞日志 | §4.3 GATE/I8；§4.6；T-gate/T-obs | 达成 |
| 6 | T14 加 Electron Node；非 NTFS 启动探测落地为启动断言 | §6.2；T14 | 设计层达成（Electron 探针如实标注未实测、列为 Phase 0） |

## 9. 证据等级

| 结论 | 等级 |
|---|---|
| P1-1（release Map 洞） | 静态确定性推演（纯控制流，无 FS 语义依赖；置信度：确定） |
| P2-1（RESTORE 楔死态） | 静态时序推演（逐步 FS 状态），原语前提均为设计方+第三轮双运行时实测一致语义；未做多进程全协议复现（实现不存在）；置信度：高 |
| rename 双成功常态 + dst 撕裂读 | 探针实测（设计方附录 A、第三轮 §7 各 100 轮双进程一致；我方 %TEMP% 独立探针 3 个单轮样本：1 例单胜者+完整内容、2 例双成功且其中一侧撕裂读 10/208 字节——与 §4.2 自我断言一致）。我方多轮连续探针受本机执行沙箱限制未跑满（如实披露） |
| F1 主交错/深停顿变体闭合 | 静态时序推演 + 上述原语实测（置信度：高） |
| Electron 内置 Node 语义 | 未实测（v2 已如实标注，Phase 0 前置） |
| unlink-on-dir 语义（P3-1） | 静态推断（标准 POSIX/Win32 语义），探针未执行到该断言 |

探针脚本与产物位于 %TEMP%/deltareview-probe/，未触碰仓库。

## 10. 最终准入裁定

**BLOCK。**

理由：六项准入条件中，条件 2 实质未达成——release 的身份机制（RL0/RL1 + I6 后半句 + T-dup-release 断言）在其自身声称关闭的 intervening reacquire 场景下可删除后继者的活锁（P1-1，确定性推演），Phase 1 照现伪代码实现即固化缺陷；同时 F1 修复机制存在未处理 aftermath（P2-1：RESTORE 遗留 reaping 楔死态，设计文本对其自愈边界的描述与实际推演不符），T-desync b 缺少能暴露该状态的终态断言（P3-3c）。

两项均为设计级小修、方向明确（调用者作用域释放令牌重写 RL0-RL4；RESTORE-OK 补自身 reaping 清理 + §10 如实披露 + T-desync b 终态断言），不动摇 v2 已达成的发布侧互斥结构、GATE、准入门主体与可观测性设计。修订完成后可做一次窄范围 delta（仅 release 段 + RESTORE 段 + 两个测试条目），无需全量重审。

最终准入权在主 Agent。本报告不修改任何设计文档、不进入 Phase 0/1。

---

审查者：独立 Pre-PR Reviewer。全部结论以本报告引用的设计文档行号、源码行号与三方探针记录为准；未执行任何仓库内写操作（唯一新增=本报告）。
